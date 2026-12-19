import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync, mkdirSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Schema validation.
 *
 * `validateSchema` checks a `TableDef` for structural errors (missing type,
 * bad autoIncrement/references/CHECK combos, unknown index columns, …) and
 * returns non-fatal warnings (e.g. non-standard column type names, which
 * SQLite accepts via type affinity). It is shared by `db.define()` and
 * `loadTableDefSync()` so that JSON-loaded table definitions are validated at
 * load time, not deferred until `define()`.
 *
 * `schemaHasReferences` is used to warn when foreign keys are declared but the
 * connection has `enableForeignKeyConstraints: false`.
 */
const VALID_COLUMN_TYPES = new Set([
    'INTEGER', 'REAL', 'TEXT', 'BLOB', 'NUMERIC',
    'BOOLEAN', 'DATE', 'DATETIME', 'TIMESTAMP',
    'CHAR', 'VARCHAR', 'NCHAR', 'NVARCHAR', 'CLOB',
    'DOUBLE', 'FLOAT', 'DECIMAL', 'TINYINT', 'SMALLINT',
    'MEDIUMINT', 'BIGINT', 'INT', 'INT2', 'INT8',
]);
const VALID_REF_ACTIONS = new Set([
    'CASCADE', 'SET NULL', 'SET DEFAULT', 'RESTRICT', 'NO ACTION',
]);
/**
 * SQLite accepts arbitrary type names (type affinity), including multi-word
 * names like `UNSIGNED BIG INT`, `DOUBLE PRECISION` and sized forms like
 * `VARCHAR(255)` / `DECIMAL(10,5)`. But the type name is emitted verbatim
 * into DDL, so it must not be able to carry SQL metacharacters. This pattern
 * allows the legitimate shapes and rejects `;`, quotes, comments, and
 * parentheses beyond a numeric size.
 */
const SAFE_COLUMN_TYPE_RE = /^[A-Za-z_][A-Za-z0-9_ ]*(?:\(\s*\d+\s*(?:,\s*\d+\s*)?\))?$/;
/**
 * Constraint keywords that must never appear inside a type name. SQLite
 * accepts arbitrary type names (letters and spaces), so `TEXT NOT NULL`
 * matches the character-level shape — but emitting it verbatim would inject
 * a constraint (or a second primary key) into the column definition.
 */
const FORBIDDEN_TYPE_KEYWORD_RE = /\b(PRIMARY|KEY|NOT|NULL|DEFAULT|UNIQUE|CHECK|REFERENCES|COLLATE|CONSTRAINT|AUTOINCREMENT|GENERATED|AS|WITHOUT|ROWID|STRICT)\b/i;
/** Types SQLite accepts in a STRICT table (case-insensitive). */
const STRICT_COLUMN_TYPES = new Set(['INT', 'INTEGER', 'REAL', 'TEXT', 'BLOB', 'ANY']);
const PLAIN_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_$]*$/;
/** Runtime guard: is `type` a safe SQLite type name for DDL emission? */
function isSafeColumnType(type) {
    return (typeof type === 'string' &&
        SAFE_COLUMN_TYPE_RE.test(type) &&
        !FORBIDDEN_TYPE_KEYWORD_RE.test(type));
}
function schemaHasReferences(schema) {
    return Object.values(schema.columns).some((col) => col.references !== undefined);
}
function validateSchema(schema) {
    const errors = [];
    const warnings = [];
    let primaryKeyCount = 0;
    if (!schema.name) {
        errors.push('Table name is required.');
    }
    else if (!/^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)?$/.test(schema.name)) {
        errors.push(`Invalid table name: "${schema.name}". ` +
            'Use "table" or "schema.table" (for attached databases).');
    }
    const colNames = Object.keys(schema.columns);
    if (colNames.length === 0) {
        errors.push('At least one column is required.');
    }
    for (const name of colNames) {
        const col = schema.columns[name];
        if (col.primaryKey)
            primaryKeyCount++;
        if (!col.type) {
            errors.push(`Column "${name}" is missing a "type".`);
        }
        else if (!isSafeColumnType(col.type)) {
            errors.push(`Column "${name}": unsupported/unsafe type "${col.type}". ` +
                'Types must be a plain SQLite type name (letters, digits, spaces) with an optional ' +
                'numeric size, e.g. TEXT, INTEGER, VARCHAR(255), UNSIGNED BIG INT.');
        }
        else if (!VALID_COLUMN_TYPES.has(col.type.toUpperCase())) {
            // SQLite accepts arbitrary type names (type affinity). Follow SQLite's
            // semantics but warn — a non-standard type name is often a typo.
            warnings.push(`Column "${name}" has a non-standard type "${col.type}". ` +
                'SQLite accepts it (type affinity), but ensure this is intentional.');
        }
        if (col.autoIncrement && (!col.primaryKey || col.type.toUpperCase() !== 'INTEGER')) {
            errors.push(`Column "${name}": autoIncrement requires type INTEGER and primaryKey=true.`);
        }
        if (schema.withoutRowId && col.autoIncrement) {
            errors.push(`Column "${name}": AUTOINCREMENT is not allowed in a WITHOUT ROWID table.`);
        }
        if (col.default !== undefined && typeof col.default === 'object' && col.default !== null) {
            const defaultParams = col.default.params;
            if (Array.isArray(defaultParams) && defaultParams.length > 0) {
                errors.push(`Column "${name}": DEFAULT clause cannot contain bound parameters. ` +
                    'Use a plain SQL fragment without params, e.g. sql`(datetime(\'now\'))`.');
            }
        }
        if (schema.strict && typeof col.type === 'string' && isSafeColumnType(col.type)) {
            if (!STRICT_COLUMN_TYPES.has(col.type.toUpperCase())) {
                errors.push(`Column "${name}": type "${col.type}" is not allowed in a STRICT table. ` +
                    'STRICT tables only accept INT, INTEGER, REAL, TEXT, BLOB or ANY.');
            }
        }
        if (col.references) {
            if (!PLAIN_IDENT_RE.test(col.references.table)) {
                errors.push(`Column "${name}": invalid references.table "${col.references.table}".`);
            }
            if (!PLAIN_IDENT_RE.test(col.references.column)) {
                errors.push(`Column "${name}": invalid references.column "${col.references.column}".`);
            }
        }
        if (col.references) {
            const ref = col.references;
            if (ref.onDelete && !VALID_REF_ACTIONS.has(ref.onDelete)) {
                errors.push(`Column "${name}": invalid onDelete "${ref.onDelete}".`);
            }
            if (ref.onUpdate && !VALID_REF_ACTIONS.has(ref.onUpdate)) {
                errors.push(`Column "${name}": invalid onUpdate "${ref.onUpdate}".`);
            }
        }
        if (col.check && typeof col.check !== 'string' && col.check.params.length > 0) {
            errors.push(`Column "${name}": CHECK constraint cannot contain bound parameters.`);
        }
    }
    // A composite primary key is legal (and required by most WITHOUT ROWID
    // tables), but AUTOINCREMENT only works on the single INTEGER PRIMARY KEY.
    if (primaryKeyCount > 1) {
        const autoIncrementColumns = colNames.filter((n) => schema.columns[n].autoIncrement);
        if (autoIncrementColumns.length > 0) {
            errors.push(`Table "${schema.name}": AUTOINCREMENT cannot be combined with a composite primary key ` +
                `(column "${autoIncrementColumns[0]}").`);
        }
    }
    if (schema.withoutRowId && primaryKeyCount === 0) {
        errors.push(`Table "${schema.name}": WITHOUT ROWID requires a PRIMARY KEY.`);
    }
    // Validate indexes
    if (schema.indexes) {
        const idxNames = new Set();
        for (const idx of schema.indexes) {
            if (!PLAIN_IDENT_RE.test(idx.name)) {
                errors.push(`Invalid index name: "${idx.name}". Use a plain SQL identifier.`);
            }
            const key = idx.name.toLowerCase();
            if (idxNames.has(key)) {
                errors.push(`Duplicate index name: "${idx.name}".`);
            }
            idxNames.add(key);
            if (idx.columns.length === 0) {
                errors.push(`Index "${idx.name}" has no columns.`);
            }
            for (const c of idx.columns) {
                const colName = typeof c === 'string' ? c : c.name;
                if (!schema.columns[colName]) {
                    errors.push(`Index "${idx.name}" references unknown column "${colName}".`);
                }
            }
            if (idx.where && typeof idx.where !== 'string' && idx.where.params.length > 0) {
                errors.push(`Index "${idx.name}": WHERE clause cannot contain bound parameters.`);
            }
        }
    }
    // Validate table-level CHECK constraints
    if (schema.checks) {
        for (let i = 0; i < schema.checks.length; i++) {
            const chk = schema.checks[i];
            if (typeof chk !== 'string' && chk.params.length > 0) {
                errors.push(`CHECK constraint #${i} on table "${schema.name}" cannot contain bound parameters.`);
            }
        }
    }
    return { errors, warnings };
}
/**
 * SQLite silently skips CREATE INDEX IF NOT EXISTS when another table in
 * the schema already owns the name. Check every declaration before changing
 * the connection's registry: failed definitions must not reserve any names.
 * Validated identifiers are ASCII, so folding case matches SQLite here.
 */
function registerIndexes(schema, owners) {
    if (!schema.indexes?.length)
        return;
    const dot = schema.name.indexOf('.');
    const namespace = dot < 0 ? 'main' : schema.name.slice(0, dot);
    const table = schema.name.slice(dot + 1).toLowerCase();
    const keys = schema.indexes.map(({ name }) => {
        const key = `${namespace}.${name}`.toLowerCase();
        const owner = owners.get(key);
        if (owner !== undefined && owner.slice(owner.indexOf('.') + 1).toLowerCase() !== table) {
            throw new Error(`Index name "${name}" is already used by table "${owner}" in schema ` +
                `"${namespace}". SQLite index names are per-schema — reusing one ` +
                'would silently skip creating the second index.');
        }
        return key;
    });
    for (const key of keys)
        owners.set(key, schema.name);
}

/**
 * Sqlo type definitions.
 * All canonical types live here — column definitions, table schemas,
 * type inference helpers, and where expression operators.
 */
// ---------------------------------------------------------------------------
// Symbol brands for SqlFragment and Ident
// ---------------------------------------------------------------------------
const SQL_FRAGMENT = Symbol('sqlo.sqlFragment');
const SQL_IDENT = Symbol('sqlo.sqlIdent');

/**
 * Safe SQL composition helpers.
 *
 * - `sql\`...\`` — tagged template that builds a SqlFragment with bound params.
 * - `sql.ident('col')` — safely quoted identifier.
 * - `sql.raw(text, params?)` — manual fragment.
 * - `quoteIdent(name)` — double-quote and escape a SQL identifier.
 */
// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const IDENT_RE = /^(?:[A-Za-z_][A-Za-z0-9_$]*)(?:\.[A-Za-z_][A-Za-z0-9_$]*)*$/;
/**
 * Runtime check — is `name` a safe single/qualified SQL identifier?
 * Used by DDL generators to reject injection-prone inputs that are emitted
 * unquoted (collation names, etc.).
 */
function isValidIdent(name) {
    return IDENT_RE.test(name);
}
/**
 * Double-quote a SQL identifier (table name, column name), splitting on `.`.
 * Throws on invalid characters.
 */
function quoteIdent(name) {
    if (!IDENT_RE.test(name)) {
        throw new Error(`Invalid SQL identifier: "${name}". ` +
            'Identifiers must match /[A-Za-z_][A-Za-z0-9_$]*(\\.[A-Za-z_][A-Za-z0-9_$]*)*/');
    }
    return name
        .split('.')
        .map((part) => `"${part.replace(/"/g, '""')}"`)
        .join('.');
}
/**
 * Quote a table reference (supports "table AS alias").
 */
function quoteTable(table) {
    const parts = table.split(/\s+as\s+/i);
    if (parts.length === 2) {
        const [t, alias] = parts;
        return `${quoteIdent(t)} AS ${quoteIdent(alias)}`;
    }
    // Without alias, split on whitespace (e.g. "table alias")
    const space = table.lastIndexOf(' ');
    if (space > 0) {
        const t = table.slice(0, space).trim();
        const alias = table.slice(space + 1).trim();
        if (t && alias && IDENT_RE.test(t) && IDENT_RE.test(alias)) {
            return `${quoteIdent(t)} AS ${quoteIdent(alias)}`;
        }
    }
    return quoteIdent(table);
}
// ---------------------------------------------------------------------------
// Brands
// ---------------------------------------------------------------------------
function isTemplateStringsArray(v) {
    return (Array.isArray(v) &&
        Object.prototype.hasOwnProperty.call(v, 'raw'));
}
// ---------------------------------------------------------------------------
// sql tagged template
// ---------------------------------------------------------------------------
/**
 * Tagged template for safe SQL composition.
 *
 * ```ts
 * sql\`SELECT * FROM users WHERE name = ${name}\`
 * ```
 *
 * Interpolated values become `?` placeholders with auto-collected parameters.
 * Use `sql.ident(...)` to interpolate identifiers (safe auto-quoting).
 */
function sql(strings, ...values) {
    if (!isTemplateStringsArray(strings)) {
        throw new TypeError('sql\`...\` must be used as a tagged template literal, not a function call.');
    }
    const parts = [];
    const params = [];
    for (let i = 0; i < strings.length; i++) {
        parts.push(strings[i]);
        if (i < values.length) {
            const v = values[i];
            if (isFragment(v)) {
                parts.push(v.text);
                params.push(...v.params);
            }
            else if (isIdent(v)) {
                parts.push(quoteIdent(v.value));
            }
            else {
                parts.push('?');
                params.push(v);
            }
        }
    }
    return Object.freeze({
        [SQL_FRAGMENT]: true,
        text: parts.join(''),
        params,
    });
}
// ---------------------------------------------------------------------------
// Raw fragment helper
// ---------------------------------------------------------------------------
/**
 * Create a SqlFragment manually (no param binding applied — caller is responsible).
 */
function raw(text, params = []) {
    return Object.freeze({
        [SQL_FRAGMENT]: true,
        text,
        params,
    });
}
// ---------------------------------------------------------------------------
// Identifier helper
// ---------------------------------------------------------------------------
sql.ident = function ident(name) {
    if (!IDENT_RE.test(name)) {
        throw new Error(`Invalid identifier: "${name}". ` +
            'Must match /[A-Za-z_][A-Za-z0-9_$]*(\\.[A-Za-z_][A-Za-z0-9_$]*)*/');
    }
    return Object.freeze({
        [SQL_IDENT]: true,
        value: name,
    });
};
// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------
/**
 * Type guard — is `v` a `SqlFragment` (created by `sql\`...\`` or `raw()`)?
 */
function isFragment(v) {
    return typeof v === 'object' && v !== null && v[SQL_FRAGMENT] === true;
}
/**
 * Type guard — is `v` an `Ident` (created by `sql.ident()`)?
 */
function isIdent(v) {
    return typeof v === 'object' && v !== null && v[SQL_IDENT] === true;
}

/**
 * DDL (Data Definition Language) generators.
 * Translates a TableDef into CREATE TABLE / CREATE INDEX statements.
 */
// ---------------------------------------------------------------------------
// Fragment coercion
// ---------------------------------------------------------------------------
/**
 * Coerce a CHECK/WHERE expression to a SqlFragment.
 * Plain strings are treated as raw SQL with no bound params.
 */
function toFragment(x) {
    if (typeof x === 'string') {
        return { text: x, params: [] };
    }
    return x;
}
// ---------------------------------------------------------------------------
// Literal → SQLite default value representation
// ---------------------------------------------------------------------------
function escapeDefaultLiteral(value) {
    if (value === null || value === undefined)
        return 'NULL';
    if (typeof value === 'number')
        return String(value);
    if (typeof value === 'bigint')
        return String(value);
    if (typeof value === 'boolean')
        return value ? '1' : '0';
    if (isFragment(value)) {
        if (value.params.length > 0) {
            throw new Error('DEFAULT clause cannot contain bound parameters. ' +
                'Use a plain SQL fragment without params, e.g. sql`(datetime(\'now\'))`.');
        }
        return value.text;
    }
    // string
    const s = String(value);
    return `'${s.replace(/'/g, "''")}'`;
}
function columnDDL(col, options) {
    const parts = [];
    // The type is emitted verbatim, so reject anything that could carry SQL
    // metacharacters even when a schema bypassed `define()`/`validateSchema`.
    if (!isSafeColumnType(col.type)) {
        throw new Error(`Invalid/unsafe column type: "${String(col.type)}". ` +
            'Types must be a plain SQLite type name (letters, digits, spaces) with an optional numeric size.');
    }
    parts.push(col.type.toUpperCase());
    if (col.autoIncrement) {
        // SQLite only accepts AUTOINCREMENT on the single INTEGER PRIMARY KEY.
        // Validate here too: this function is public and can be called without
        // going through define()/validateSchema().
        if (!col.primaryKey || options?.omitPrimaryKey || col.type.toUpperCase() !== 'INTEGER') {
            throw new Error('AUTOINCREMENT requires a single-column INTEGER PRIMARY KEY.');
        }
    }
    if (col.primaryKey && !options?.omitPrimaryKey) {
        parts.push('PRIMARY KEY');
        if (col.autoIncrement)
            parts.push('AUTOINCREMENT');
    }
    if (col.notNull)
        parts.push('NOT NULL');
    if (col.unique)
        parts.push('UNIQUE');
    if (col.collate !== undefined) {
        // Collation names are emitted as bare identifiers — validate so a
        // hostile value can't inject DDL. Built-ins: BINARY / NOCASE / RTRIM;
        // custom collations (registered via extensions) must be plain identifiers.
        if (!isValidIdent(col.collate)) {
            throw new Error(`Invalid collation name: "${col.collate}". ` +
                'Must be a plain SQL identifier (e.g. BINARY, NOCASE, RTRIM).');
        }
        parts.push(`COLLATE ${col.collate}`);
    }
    if (col.default !== undefined)
        parts.push(`DEFAULT ${escapeDefaultLiteral(col.default)}`);
    if (col.check) {
        const chk = toFragment(col.check);
        if (chk.params.length > 0) {
            throw new Error(`Column CHECK constraint cannot contain bound parameters.`);
        }
        parts.push(`CHECK (${chk.text})`);
    }
    if (col.references) {
        const ref = col.references;
        let clause = `REFERENCES ${quoteIdent(ref.table)}(${quoteIdent(ref.column)})`;
        if (ref.onDelete)
            clause += ` ON DELETE ${ref.onDelete}`;
        if (ref.onUpdate)
            clause += ` ON UPDATE ${ref.onUpdate}`;
        parts.push(clause);
    }
    return parts.join(' ');
}
// ---------------------------------------------------------------------------
// Full CREATE TABLE
// ---------------------------------------------------------------------------
/**
 * Generate a `CREATE TABLE IF NOT EXISTS` statement from a table definition.
 * Columns, table-level CHECK constraints, `STRICT` and `WITHOUT ROWID`
 * options are all included.
 *
 * @param schema The table definition.
 * @returns A complete `CREATE TABLE IF NOT EXISTS "name" (...)` statement.
 */
function tableDDL(schema) {
    const lines = [];
    const colNames = Object.keys(schema.columns);
    // A composite primary key can only be expressed as a table-level
    // constraint. Emitting PRIMARY KEY on every column would make SQLite
    // reject the DDL ("table has more than one primary key") and would make
    // WITHOUT ROWID tables — whose primary key is usually composite —
    // impossible to create.
    const pkColumns = colNames.filter((name) => schema.columns[name].primaryKey);
    const compositePk = pkColumns.length > 1;
    if (schema.withoutRowId) {
        const auto = colNames.find((name) => schema.columns[name].autoIncrement);
        if (auto !== undefined) {
            throw new Error(`Column "${auto}": AUTOINCREMENT is not allowed in a WITHOUT ROWID table.`);
        }
    }
    if (compositePk) {
        const auto = pkColumns.find((name) => schema.columns[name].autoIncrement);
        if (auto !== undefined) {
            throw new Error(`Column "${auto}": AUTOINCREMENT cannot be combined with a composite primary key.`);
        }
    }
    for (const name of colNames) {
        const col = schema.columns[name];
        const columnOptions = compositePk ? { omitPrimaryKey: true } : undefined;
        lines.push(`  ${quoteIdent(name)} ${columnDDL(col, columnOptions)}`);
    }
    if (compositePk) {
        lines.push(`  PRIMARY KEY (${pkColumns.map((c) => quoteIdent(c)).join(', ')})`);
    }
    // Table-level CHECK constraints
    if (schema.checks) {
        for (let i = 0; i < schema.checks.length; i++) {
            const chk = toFragment(schema.checks[i]);
            if (chk.params.length > 0) {
                throw new Error(`CHECK constraint #${i} on table "${schema.name}" cannot contain bound parameters.`);
            }
            lines.push(`  CONSTRAINT "chk_${schema.name}_${i}" CHECK (${chk.text})`);
        }
    }
    const body = lines.join(',\n');
    let sql = `CREATE TABLE IF NOT EXISTS ${quoteIdent(schema.name)} (\n${body}\n)`;
    // SQLite table options are comma-separated. `STRICT WITHOUT ROWID` is a
    // syntax error; `WITHOUT ROWID, STRICT` is the documented spelling.
    const tableOptions = [];
    if (schema.withoutRowId)
        tableOptions.push('WITHOUT ROWID');
    if (schema.strict)
        tableOptions.push('STRICT');
    if (tableOptions.length > 0)
        sql += ` ${tableOptions.join(', ')}`;
    return sql;
}
// ---------------------------------------------------------------------------
// Index DDL
// ---------------------------------------------------------------------------
/**
 * Generate `CREATE [UNIQUE] INDEX IF NOT EXISTS` statements for every index
 * declared in the table definition, including partial-index `WHERE` clauses
 * and per-column sort directions.
 *
 * @param schema The table definition.
 * @returns One `CREATE INDEX` statement per declared index; an empty array
 *   when the schema declares no indexes.
 */
function indexDDLs(schema) {
    if (!schema.indexes || schema.indexes.length === 0)
        return [];
    // SQLite qualifies the index, not the table, in CREATE INDEX statements.
    const dot = schema.name.indexOf('.');
    const prefix = schema.name.slice(0, dot + 1);
    const table = quoteIdent(schema.name.slice(dot + 1));
    return schema.indexes.map((idx) => {
        const colList = idx.columns.map((c) => {
            if (typeof c === 'string')
                return quoteIdent(c);
            // Direction is emitted unquoted — whitelist it (runtime callers may
            // pass arbitrary strings that TypeScript can't see).
            const dir = c.direction?.toUpperCase();
            if (dir !== undefined && dir !== 'ASC' && dir !== 'DESC') {
                throw new Error(`Invalid index direction "${c.direction}" for index "${idx.name}". Expected "ASC" or "DESC".`);
            }
            return `${quoteIdent(c.name)}${dir ? ` ${dir}` : ''}`;
        }).join(', ');
        const unique = idx.unique ? 'UNIQUE ' : '';
        let sql = `CREATE ${unique}INDEX IF NOT EXISTS ${quoteIdent(prefix + idx.name)} ON ${table} (${colList})`;
        if (idx.where) {
            const predicate = toFragment(idx.where);
            if (predicate.params.length > 0) {
                throw new Error(`Index "${idx.name}": WHERE clause cannot contain bound parameters.`);
            }
            sql += ` WHERE ${predicate.text}`;
        }
        return sql;
    });
}

/**
 * Fluent SQLite query builder.
 * Generates SELECT statements with parameter binding.
 */
var _a;
// ---------------------------------------------------------------------------
// QueryBuilder
// ---------------------------------------------------------------------------
/**
 * Fluent SQLite SELECT query builder.
 *
 * Builds a parameter-bound SELECT statement through method chaining and
 * executes it with `all()` / `first()` / `count()` / `pluck()`. Obtain one
 * via `model.query()`.
 */
class QueryBuilder {
    #s;
    #exec;
    /**
     * @param exec Executor that runs prepared statements (usually a Sqlo).
     * @param table Table name to query (`"table"` or `"schema.table"`).
     */
    constructor(exec, table) {
        this.#exec = exec;
        this.#s = {
            selectCols: null,
            distinct: false,
            table,
            joins: [],
            whereGroups: [],
            groupBys: [],
            havings: [],
            orderBys: [],
            limitV: null,
            offsetV: null,
        };
    }
    // ---- SELECT ----
    /**
     * Restrict the SELECT to the given columns (quoted as identifiers).
     * Calling with no arguments resets to `SELECT *`.
     */
    select(...cols) {
        this.#s.selectCols = cols.map((c) => typeof c === 'string'
            ? { text: quoteIdent(c), params: [], simple: true }
            : { text: c.text, params: [...c.params], simple: false });
        return this;
    }
    /** Emit `SELECT DISTINCT` to de-duplicate result rows. */
    distinct() {
        this.#s.distinct = true;
        return this;
    }
    // ---- JOIN ----
    #join(type, table, on) {
        this.#s.joins.push({ type, table, on });
        return this;
    }
    /** INNER JOIN `table` on a `sql\`...\`` ON clause. */
    join(table, on) {
        return this.#join('INNER', table, on);
    }
    /** LEFT JOIN `table` on a `sql\`...\`` ON clause. */
    leftJoin(table, on) {
        return this.#join('LEFT', table, on);
    }
    /** RIGHT JOIN `table` on a `sql\`...\`` ON clause. */
    rightJoin(table, on) {
        return this.#join('RIGHT', table, on);
    }
    /** FULL OUTER JOIN `table` on a `sql\`...\`` ON clause. */
    fullJoin(table, on) {
        return this.#join('FULL', table, on);
    }
    // ---- WHERE ----
    /**
     * Add a condition combined with the existing ones via AND.
     * Accepts a plain-object expression (`{ age: { gte: 18 } }`, `{ id: [1,2] }`,
     * `{ name: null }`) or a `sql\`...\`` fragment.
     */
    where(cond) {
        this.#s.whereGroups.push({ type: 'AND', fragments: this.#objectToFragments(cond) });
        return this;
    }
    /**
     * Add a condition combined with the existing ones via OR.
     * Same accepted shapes as `where()`.
     */
    orWhere(cond) {
        this.#s.whereGroups.push({ type: 'OR', fragments: this.#objectToFragments(cond) });
        return this;
    }
    /**
     * Append a raw SQL fragment as an AND condition (no param binding).
     * Prefer `where(sql\`...\`)` for safety.
     */
    raw(fragment) {
        const frag = typeof fragment === 'string'
            ? { text: fragment, params: [], $$sql: true }
            : fragment;
        this.#s.whereGroups.push({ type: 'AND', fragments: [parenWrap(frag)] });
        return this;
    }
    // ---- GROUP / HAVING / ORDER ----
    /** GROUP BY the given columns (quoted as identifiers). */
    groupBy(...cols) {
        this.#s.groupBys.push(...cols.map((c) => typeof c === 'string'
            ? { text: quoteIdent(c), params: [] }
            : { text: c.text, params: [...c.params] }));
        return this;
    }
    /** HAVING condition on aggregated groups — same shapes as `where()`. */
    having(cond) {
        this.#s.havings.push({ type: 'AND', fragments: this.#objectToFragments(cond) });
        return this;
    }
    /**
     * ORDER BY a column (quoted) or a `sql\`...\`` fragment, with an optional
     * direction (`'ASC'` default, or `'DESC'`).
     */
    orderBy(col, dir = 'ASC') {
        const d = dir.toUpperCase();
        if (d !== 'ASC' && d !== 'DESC') {
            throw new Error(`Invalid orderBy direction: "${dir}". Expected "ASC" or "DESC".`);
        }
        if (isFragment(col)) {
            // Keep the fragment's bound params — ORDER BY can legitimately contain
            // placeholders (e.g. CASE WHEN ? ...). Dropping them would silently bind
            // them to NULL in node:sqlite instead of failing.
            this.#s.orderBys.push({ col: col.text, dir: d, params: [...col.params] });
            return this;
        }
        this.#s.orderBys.push({ col: quoteIdent(col), dir: d, params: [] });
        return this;
    }
    /** LIMIT the number of returned rows (bound as a parameter). */
    limit(n) {
        if (!Number.isInteger(n) || n < -1) {
            throw new Error(`Invalid limit: ${String(n)}. Expected an integer >= -1.`);
        }
        this.#s.limitV = n;
        return this;
    }
    /** OFFSET the result window (bound as a parameter; usually paired with `limit()`). */
    offset(n) {
        if (!Number.isInteger(n) || n < 0) {
            throw new Error(`Invalid offset: ${String(n)}. Expected an integer >= 0.`);
        }
        this.#s.offsetV = n;
        return this;
    }
    // ---- Build SQL ----
    /**
     * Build only the WHERE clause (with params) for the current query state.
     * Returns `{ clause, params }` where `clause` is the full
     * `WHERE ...` fragment (or `''` when no conditions were added).
     *
     * Used by `Model#update` / `Model#delete` to compose UPDATE/DELETE
     * statements without re-parsing a complete SELECT — avoids fragile
     * string slicing on the compiled SQL.
     */
    buildWhere() {
        const params = [];
        const clause = this.#buildWhereClauses(this.#s.whereGroups, params);
        return { clause, params };
    }
    /**
     * Returns the compiled SQL string and bound parameters.
     */
    toSql() {
        const parts = [];
        const params = [];
        // SELECT
        let select = 'SELECT ';
        if (this.#s.distinct)
            select += 'DISTINCT ';
        if (this.#s.selectCols && this.#s.selectCols.length > 0) {
            select += this.#s.selectCols.map((c) => c.text).join(', ');
            // SELECT-list parameters come first in the statement text, so they
            // must be bound before JOIN / WHERE / ... parameters.
            for (const c of this.#s.selectCols)
                params.push(...c.params);
        }
        else {
            select += '*';
        }
        parts.push(select);
        // FROM
        parts.push(`FROM ${quoteTable(this.#s.table)}`);
        // JOINs
        for (const join of this.#s.joins) {
            const jt = join.type === 'INNER' ? 'JOIN' : `${join.type} JOIN`;
            parts.push(`${jt} ${quoteTable(join.table)} ON ${join.on.text}`);
            params.push(...join.on.params);
        }
        // WHERE
        const whereSql = this.#buildWhereClauses(this.#s.whereGroups, params);
        if (whereSql)
            parts.push(whereSql);
        // GROUP BY
        if (this.#s.groupBys.length > 0) {
            parts.push(`GROUP BY ${this.#s.groupBys.map((g) => g.text).join(', ')}`);
            for (const g of this.#s.groupBys)
                params.push(...g.params);
        }
        // HAVING
        const havingSql = this.#buildWhereClauses(this.#s.havings, params, 'HAVING');
        if (havingSql)
            parts.push(havingSql);
        // ORDER BY
        if (this.#s.orderBys.length > 0) {
            parts.push(`ORDER BY ${this.#s.orderBys.map((o) => `${o.col} ${o.dir}`).join(', ')}`);
            for (const o of this.#s.orderBys)
                params.push(...o.params);
        }
        // LIMIT / OFFSET. SQLite rejects a bare OFFSET, so an offset without a
        // limit compiles to `LIMIT -1 OFFSET ?` (SQLite's documented "no limit"
        // form).
        if (this.#s.limitV !== null) {
            parts.push('LIMIT ?');
            params.push(this.#s.limitV);
        }
        else if (this.#s.offsetV !== null) {
            parts.push('LIMIT -1');
        }
        if (this.#s.offsetV !== null) {
            parts.push('OFFSET ?');
            params.push(this.#s.offsetV);
        }
        return { sql: parts.join(' '), params };
    }
    // ---- Build helpers (terminal SQL, not executed) ----
    /**
     * Compile the `first()` query — a LIMIT 1 copy of the current builder.
     * Pure: does not mutate the builder and never executes. Shared with the
     * async `AsyncQueryBuilder`, which reuses the exact same SQL.
     */
    buildFirstSql() {
        return this.#clone().limit(1).toSql();
    }
    /**
     * Compile the `count()` query — COUNT(*) over the current builder.
     * Pure: never executes. Shared with the async `AsyncQueryBuilder`.
     */
    buildCountSql() {
        const params = [];
        let countSql;
        // Anything that changes which rows the builder returns — a join, a
        // GROUP BY / HAVING, a LIMIT / OFFSET, or a projection DISTINCT cannot
        // be reduced to COUNT(*) — is counted by wrapping the compiled query.
        const needsSubquery = this.#s.groupBys.length > 0 ||
            this.#s.havings.length > 0 ||
            this.#s.joins.length > 0 ||
            this.#s.limitV !== null ||
            this.#s.offsetV !== null ||
            (this.#s.distinct &&
                !(this.#s.selectCols &&
                    this.#s.selectCols.length === 1 &&
                    this.#s.selectCols[0].simple));
        if (needsSubquery) {
            // Wrap in subquery to handle GROUP BY / JOIN row multiplication
            const inner = this.toSql();
            countSql = `SELECT COUNT(*) AS "c" FROM (${inner.sql})`;
            params.push(...inner.params);
        }
        else if (this.#s.distinct) {
            // needsSubquery is false here, so DISTINCT is over exactly one plain
            // projected column — the cheap COUNT(DISTINCT col) form.
            const colText = this.#s.selectCols[0].text;
            countSql = `SELECT COUNT(DISTINCT ${colText}) AS "c" FROM ${quoteTable(this.#s.table)}`;
            const whereClause = this.#buildWhereClauses(this.#s.whereGroups, params);
            if (whereClause)
                countSql += ` ${whereClause}`;
        }
        else {
            countSql = `SELECT COUNT(*) AS "c" FROM ${quoteTable(this.#s.table)}`;
            const whereClause = this.#buildWhereClauses(this.#s.whereGroups, params);
            if (whereClause)
                countSql += ` ${whereClause}`;
        }
        return { sql: countSql, params };
    }
    /**
     * Compile the `pluck(col)` query — a SELECT of a single column copy of the
     * current builder. Pure: never executes. Shared with the async
     * `AsyncQueryBuilder`.
     */
    buildPluckSql(col) {
        return this.#clone().select(col).toSql();
    }
    // ---- Execute ----
    /**
     * Execute and return all matching rows.
     */
    all() {
        const { sql, params } = this.toSql();
        const stmt = this.#exec.prepare(sql);
        return stmt.all(...params);
    }
    /**
     * Execute and return the first row, or undefined if none.
     * Does not mutate the builder — the underlying LIMIT 1 is applied on a
     * copy, so the builder stays reusable afterwards.
     */
    first() {
        const { sql, params } = this.buildFirstSql();
        const stmt = this.#exec.prepare(sql);
        return stmt.get(...params);
    }
    /**
     * Execute COUNT query.
     */
    count() {
        const { sql, params } = this.buildCountSql();
        const stmt = this.#exec.prepare(sql);
        const row = stmt.get(...params);
        // Coerce: with readBigInts the driver returns a bigint, but COUNT never
        // exceeds the safe-integer range in realistic use — surface a number.
        return row?.c === undefined ? 0 : Number(row.c);
    }
    /**
     * Execute and return values of a single column.
     * Does not mutate the builder — projection is applied on a copy.
     */
    pluck(col) {
        const { sql, params } = this.buildPluckSql(col);
        const stmt = this.#exec.prepare(sql);
        const rows = stmt.all(...params);
        return rows.map((r) => r[col]);
    }
    // ---- Internal helpers ----
    /**
     * Return a shallow copy of this builder with the same query state.
     * Used by terminal methods (first, pluck) so they don't mutate the
     * original builder, keeping it reusable for further chaining.
     */
    #clone() {
        const copy = new _a(this.#exec, this.#s.table);
        copy.#s = {
            selectCols: this.#s.selectCols
                ? this.#s.selectCols.map((c) => ({ ...c, params: [...c.params] }))
                : null,
            distinct: this.#s.distinct,
            table: this.#s.table,
            joins: [...this.#s.joins],
            whereGroups: this.#s.whereGroups.map((g) => ({
                type: g.type,
                fragments: [...g.fragments],
            })),
            groupBys: this.#s.groupBys.map((g) => ({ ...g, params: [...g.params] })),
            havings: this.#s.havings.map((g) => ({
                type: g.type,
                fragments: [...g.fragments],
            })),
            orderBys: this.#s.orderBys.map((o) => ({ ...o, params: [...o.params] })),
            limitV: this.#s.limitV,
            offsetV: this.#s.offsetV,
        };
        return copy;
    }
    #buildWhereClauses(groups, params, keyword = 'WHERE') {
        // Drop empty groups (e.g. `where({})`) BEFORE pairing conditions with
        // operators. Previously an empty group was skipped while building the SQL
        // but still consumed an index in the operator loop, so a later OR could be
        // silently turned into an AND.
        const nonEmpty = groups.filter((g) => g.fragments.length > 0);
        if (nonEmpty.length === 0)
            return '';
        const groupSqls = nonEmpty.map((group) => group.fragments
            .map((f) => {
            params.push(...f.params);
            return f.text;
        })
            .join(' AND '));
        // Build the group join left-to-right (the order the caller chained the
        // conditions). When the operator changes, the accumulated result needs
        // parentheses only if it is already compound — a single simple condition
        // does not ("a AND b OR c" is not the same as "(a AND b) OR c", but
        // "a AND b" where a/b are single conditions is fine).
        //
        // Compound-ness is tracked structurally, never by scanning SQL text: a
        // fragment may legitimately contain the words AND/OR inside a string
        // literal or subquery.
        let result = groupSqls[0];
        let lastOp = nonEmpty[0].type;
        let compound = nonEmpty[0].fragments.length > 1;
        for (let i = 1; i < nonEmpty.length; i++) {
            const op = nonEmpty[i].type;
            const cur = groupSqls[i];
            if (op === lastOp) {
                result += ` ${op} ${cur}`;
            }
            else {
                if (compound)
                    result = `(${result})`;
                result += ` ${op} ${cur}`;
                lastOp = op;
            }
            compound = true;
        }
        return `${keyword} ${result}`;
    }
    #objectToFragments(cond) {
        // A caller-supplied fragment may mix AND/OR at any precedence. Wrapping
        // it keeps its internal semantics when it is combined with other
        // conditions ("a OR b" AND c must not become "a OR b AND c").
        if (isFragment(cond))
            return [parenWrap(cond)];
        const fragments = [];
        const entries = Object.entries(cond);
        for (const [key, val] of entries) {
            if (val === undefined)
                continue;
            const col = quoteIdent(key);
            fragments.push(this.#valueToFragment(col, val));
        }
        return fragments;
    }
    #valueToFragment(col, val) {
        // null
        if (val === null) {
            return { text: `${col} IS NULL`, params: [] };
        }
        // array → IN
        if (Array.isArray(val)) {
            if (val.length === 0) {
                return { text: '0', params: [] };
            }
            const placeholders = val.map(() => '?').join(', ');
            return { text: `${col} IN (${placeholders})`, params: extractValues(val) };
        }
        // Binary column values (BLOB) are scalars, not operator objects. Without
        // this they would be read as an operator map with numeric keys and throw
        // "Unknown where operator: 0".
        if (val instanceof Uint8Array) {
            return { text: `${col} = ?`, params: [val] };
        }
        // WhereOps object
        if (typeof val === 'object' && val !== null) {
            // Only a plain object can describe operators. Anything else (Date, Map,
            // Set, class instance, ...) is a mistake; silently treating it as an
            // empty operator set used to produce `1` (match EVERY row) and turn a
            // scoped update/delete into a full-table one.
            if (!isPlainObject(val)) {
                throw new Error(`Invalid WHERE value for column "${col}": expected a scalar, an array, a binary value, ` +
                    `or an operator object, got ${describeValue(val)}. ` +
                    'Wrap raw SQL expressions in a sql fragment instead.');
            }
            const ops = val;
            const fragments = [];
            for (const [op, opVal] of Object.entries(ops)) {
                if (opVal === undefined)
                    continue;
                const f = this.#opToFragment(col, op, opVal);
                if (f)
                    fragments.push(f);
            }
            if (fragments.length === 0) {
                // An operator object with no effective operator must never degrade to
                // a match-all condition: `{ eq: undefined }` would otherwise filter
                // nothing and affect every row.
                throw new Error(`Empty WHERE condition for column "${col}": an operator object must set at least ` +
                    'one operator (eq, ne, gt, gte, lt, lte, like, notLike, glob, notGlob, in, notIn, ' +
                    'between, is, isNot, isNull, notNull).');
            }
            // Multiple ops on same column: AND-join them
            const combined = fragments.map((f) => f.text).join(' AND ');
            const paramList = fragments.flatMap((f) => f.params);
            return { text: combined, params: paramList };
        }
        // plain value: col = ?
        return { text: `${col} = ?`, params: [val] };
    }
    #opToFragment(col, op, val) {
        switch (op) {
            case 'eq': return { text: `${col} = ?`, params: [val] };
            case 'ne': return { text: `${col} <> ?`, params: [val] };
            case 'gt': return { text: `${col} > ?`, params: [val] };
            case 'gte': return { text: `${col} >= ?`, params: [val] };
            case 'lt': return { text: `${col} < ?`, params: [val] };
            case 'lte': return { text: `${col} <= ?`, params: [val] };
            case 'like': return { text: `${col} LIKE ?`, params: [val] };
            case 'notLike': return { text: `${col} NOT LIKE ?`, params: [val] };
            case 'glob': return { text: `${col} GLOB ?`, params: [val] };
            case 'notGlob': return { text: `${col} NOT GLOB ?`, params: [val] };
            case 'in': {
                const arr = requireArray(op, val);
                if (arr.length === 0)
                    return { text: '0', params: [] };
                const ph = arr.map(() => '?').join(', ');
                return { text: `${col} IN (${ph})`, params: extractValues(arr) };
            }
            case 'notIn': {
                const arr = requireArray(op, val);
                if (arr.length === 0)
                    return { text: '1', params: [] };
                const ph = arr.map(() => '?').join(', ');
                return { text: `${col} NOT IN (${ph})`, params: extractValues(arr) };
            }
            case 'between': {
                const pair = requireArray(op, val);
                if (pair.length !== 2) {
                    throw new Error(`Where operator "between" requires a [min, max] tuple with exactly 2 elements, ` +
                        `got ${pair.length}.`);
                }
                return { text: `${col} BETWEEN ? AND ?`, params: [pair[0], pair[1]] };
            }
            case 'is': return { text: `${col} IS ?`, params: [val] };
            case 'isNot': return { text: `${col} IS NOT ?`, params: [val] };
            case 'isNull':
                return { text: val ? `${col} IS NULL` : `${col} IS NOT NULL`, params: [] };
            case 'notNull':
                return { text: val ? `${col} IS NOT NULL` : `${col} IS NULL`, params: [] };
            default:
                throw new Error(`Unknown where operator: "${op}"`);
        }
    }
}
_a = QueryBuilder;
// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
/**
 * Parenthesize a caller-supplied fragment so its internal AND/OR precedence
 * cannot leak when the builder combines it with other conditions. The
 * fragment brand is preserved so nested `sql` template interpolation still
 * recognizes it as SQL (not a bound value).
 */
function parenWrap(fragment) {
    // A fragment with a single predicate (`age > 18`) needs no parentheses —
    // keeping it bare preserves readable SQL. Only a top-level AND/OR can
    // change meaning when the fragment is combined with other conditions.
    if (!hasTopLevelBooleanOperator(fragment.text))
        return fragment;
    return {
        [SQL_FRAGMENT]: true,
        text: `(${fragment.text})`,
        params: fragment.params,
    };
}
/**
 * Does `text` contain a top-level (unparenthesized, unquoted) AND or OR?
 * Used to decide whether a caller-supplied boolean fragment must be
 * parenthesized before it is AND/OR-joined with other conditions.
 */
function hasTopLevelBooleanOperator(text) {
    let depth = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === "'" || ch === '"' || ch === '`') {
            const quote = ch;
            i++;
            while (i < text.length) {
                if (text[i] === quote) {
                    if (text[i + 1] === quote) {
                        i++;
                    }
                    else {
                        break;
                    }
                }
                i++;
            }
            continue;
        }
        if (ch === '[') {
            const close = text.indexOf(']', i + 1);
            i = close === -1 ? text.length : close;
            continue;
        }
        if (ch === '(') {
            depth++;
            continue;
        }
        if (ch === ')') {
            if (depth > 0)
                depth--;
            continue;
        }
        if (depth !== 0)
            continue;
        if ((ch === 'A' || ch === 'a' || ch === 'O' || ch === 'o')) {
            const match = /^(AND|OR)\b/i.exec(text.slice(i));
            if (match) {
                const before = i === 0 ? '' : text[i - 1];
                if (before === '' || !/[A-Za-z0-9_$]/.test(before))
                    return true;
            }
        }
    }
    return false;
}
function extractValues(arr) {
    return arr;
}
/** Is `v` a plain object (object literal or `Object.create(null)`)? */
function isPlainObject(v) {
    if (typeof v !== 'object' || v === null)
        return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
}
/** Human-readable description of an unexpected WHERE value. */
function describeValue(v) {
    if (v instanceof Date)
        return 'a Date';
    if (v instanceof Map)
        return 'a Map';
    if (v instanceof Set)
        return 'a Set';
    const name = v?.constructor?.name;
    return name && name !== 'Object' ? `an instance of ${name}` : typeof v;
}
/** Validate that an operator value is an array with a clear error message. */
function requireArray(op, val) {
    if (!Array.isArray(val)) {
        throw new Error(`Where operator "${op}" requires an array, got ${val === null ? 'null' : typeof val}.`);
    }
    return val;
}

/**
 * Model — CRUD operations bound to a table schema.
 */
// ---------------------------------------------------------------------------
// Pure insert helpers
//
// The INSERT pipeline is shared between the synchronous `Model` and the async
// `AsyncModel`: both validate keys, compile the same SQL, and resolve the row
// the same way. Keeping these as pure functions (schema + data in, SQL + params
// out) means there is exactly one place that knows how an insert is built.
// ---------------------------------------------------------------------------
/**
 * Validate that every key in `data` is a declared column of the table.
 * Unknown keys are a programming error — surface them eagerly.
 */
function validateKeys(schema, table, data, knownColumns) {
    if (typeof data !== 'object' || data === null)
        return;
    // Models precompute this set once; the standalone helper (kept for API
    // compatibility and the async layer) falls back to building it here.
    const colSet = knownColumns ?? new Set(Object.keys(schema.columns));
    for (const key of Object.keys(data)) {
        if (!colSet.has(key)) {
            throw new Error(`Unknown column "${key}" on table "${table}". ` +
                `Valid columns: ${[...colSet].join(', ')}`);
        }
    }
}
/**
 * The primary key column names of a schema (in declaration order).
 */
function pkColumns(schema) {
    return Object.entries(schema.columns)
        .filter(([, col]) => col.primaryKey)
        .map(([name]) => name);
}
/**
 * Compile an INSERT statement for `data`. Returns the SQL, the bound values,
 * and whether the insert uses `DEFAULT VALUES` (no explicit columns).
 */
function buildInsertSql(_schema, table, data) {
    // Explicit `undefined` means "not provided" — same as an absent key. Keeping
    // it would make node:sqlite reject the binding with an opaque TypeError.
    const entries = Object.entries(data).filter(([, v]) => v !== undefined);
    const cols = entries.map(([k]) => k);
    if (cols.length === 0) {
        // INSERT with no columns: use DEFAULT VALUES
        return { sql: `INSERT INTO ${quoteIdent(table)} DEFAULT VALUES`, values: [], isEmpty: true };
    }
    const colIdents = cols.map((c) => quoteIdent(c)).join(', ');
    const placeholders = cols.map(() => '?').join(', ');
    const values = entries.map(([, v]) => v);
    return {
        sql: `INSERT INTO ${quoteIdent(table)} (${colIdents}) VALUES (${placeholders})`,
        values,
        isEmpty: false,
    };
}
/**
 * Compile the SELECT that resolves a row after insert — by `lastInsertRowid`
 * on rowid tables, or by its primary-key columns on WITHOUT ROWID tables.
 */
function resolveAfterInsertSql(schema, table, data, lastInsertRowid) {
    if (schema.withoutRowId) {
        const pks = pkColumns(schema);
        const where = {};
        for (const pk of pks) {
            const v = data[pk];
            if (v === undefined) {
                throw new Error(`Cannot resolve row after insert on WITHOUT ROWID table "${table}": ` +
                    `primary key column "${pk}" was not provided in insert data.`);
            }
            where[pk] = v;
        }
        const conds = Object.entries(where).map(([k]) => `${quoteIdent(k)} = ?`);
        return { sql: `SELECT * FROM ${quoteIdent(table)} WHERE ${conds.join(' AND ')}`, params: Object.values(where) };
    }
    // Rowid table: use lastInsertRowid (which is also the INTEGER PRIMARY KEY alias)
    return { sql: `SELECT * FROM ${quoteIdent(table)} WHERE rowid = ?`, params: [lastInsertRowid] };
}
// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------
/**
 * Typed CRUD operations bound to a single table schema.
 *
 * Created via `db.define(schema)`. Insert/read/update/delete methods are
 * type-driven by the schema's row, insert, and patch types. Tables are
 * created explicitly with `sync()` — never automatically.
 */
class Model {
    #schema;
    #exec;
    #columnNames;
    #pkCols;
    table;
    /**
     * @param exec Executor that runs prepared statements (usually a Sqlo).
     * @param schema The table definition that drives this model's types.
     */
    constructor(exec, schema) {
        this.#exec = exec;
        this.#schema = schema;
        this.table = schema.name;
        // Validation runs on every insert/update; deriving these once keeps a
        // 10k-row insertMany from allocating 10k Sets.
        this.#columnNames = new Set(Object.keys(schema.columns));
        this.#pkCols = pkColumns(schema);
    }
    // ---- Schema sync ----
    /**
     * Create the table (and indexes) if they do not exist.
     * Must be called explicitly — the ORM will not auto-create tables.
     */
    sync() {
        this.#exec.prepare(tableDDL(this.#schema)).run();
        for (const ddl of indexDDLs(this.#schema)) {
            this.#exec.prepare(ddl).run();
        }
    }
    // ---- INSERT ----
    /**
     * Insert a row and return the full row.
     */
    insert(data) {
        validateKeys(this.#schema, this.table, data, this.#columnNames);
        const { sql, values } = buildInsertSql(this.#schema, this.table, data);
        const result = this.#exec.prepare(sql).run(...values);
        // `run().lastInsertRowid` is correct even for INSERT ... DEFAULT VALUES.
        // The old separate `SELECT last_insert_rowid()` read global connection
        // state and could resolve another statement's row under concurrency.
        const { sql: selSql, params } = resolveAfterInsertSql(this.#schema, this.table, data, result.lastInsertRowid);
        return this.#exec.prepare(selSql).get(...params);
    }
    /**
     * Insert multiple rows atomically — either all succeed or none are kept.
     *
     * Wrapped in a transaction when the executor supports it (Sqlo does).
     * When called inside an outer `db.transaction(...)`, this nests via
     * SAVEPOINT and participates in the outer commit/rollback.
     */
    /**
     * Insert multiple rows and return the inserted rows (with generated ids).
     * Wrapped in a transaction when the executor supports it (Sqlo does).
     * When called inside an outer `db.transaction(...)`, this nests via
     * SAVEPOINT and participates in the outer commit/rollback.
     *
     * For very large batches, pass `{ chunkSize }` to insert in chunks — each
     * chunk gets its own transaction (when not already inside an outer
     * transaction), keeping write-lock hold time and memory bounded. Errors
     * within a chunk roll back only that chunk; previously committed chunks
     * stay.
     *
     * @example
     * model.insertMany(rows, { chunkSize: 1000 });
     */
    insertMany(rows, options) {
        if (rows.length === 0)
            return [];
        const chunkSize = options?.chunkSize ?? rows.length;
        if (!Number.isInteger(chunkSize) || chunkSize < 1) {
            throw new Error(`insertMany: chunkSize must be a positive integer, got ${options?.chunkSize}.`);
        }
        const tx = this.#exec.transaction;
        const results = [];
        if (chunkSize >= rows.length) {
            // Single batch — keep the existing atomic behaviour.
            if (tx) {
                return tx.call(this.#exec, () => rows.map((r) => this.insert(r)));
            }
            return rows.map((r) => this.insert(r));
        }
        for (let i = 0; i < rows.length; i += chunkSize) {
            const chunk = rows.slice(i, i + chunkSize);
            if (tx) {
                const inserted = tx.call(this.#exec, () => chunk.map((r) => this.insert(r)));
                results.push(...inserted);
            }
            else {
                results.push(...chunk.map((r) => this.insert(r)));
            }
        }
        return results;
    }
    // ---- SELECT ----
    /**
     * Find a row by its primary key (first primaryKey column).
     * Accepts number / bigint for INTEGER keys and string for TEXT/UUID keys.
     * Returns undefined if no rowid-based key column is found — use findOne() instead.
     */
    findById(id) {
        const pkCols = this.#pkCols;
        if (pkCols.length === 0) {
            throw new Error(`Table "${this.table}" has no primary key column defined. Use findOne() instead.`);
        }
        if (pkCols.length > 1) {
            // Matching only the first key column would return an arbitrary row of
            // the composite key — a lookup that silently reads the wrong record.
            throw new Error(`Table "${this.table}" has a composite primary key (${pkCols.join(', ')}). ` +
                'Use findOne({ ... }) with all key columns instead.');
        }
        const where = {};
        where[pkCols[0]] = id;
        return this.findOne(where);
    }
    /**
     * Find a single row matching the condition.
     */
    findOne(where) {
        const qb = this.query();
        qb.where(where);
        return qb.first();
    }
    /**
     * Find all rows matching the optional condition.
     */
    findAll(where) {
        const qb = this.query();
        if (where !== undefined)
            qb.where(where);
        return qb.all();
    }
    /**
     * Convenience: alias for findAll().
     */
    all() {
        return this.findAll();
    }
    // ---- UPDATE ----
    /**
     * Update rows matching the condition. Returns the number of affected rows.
     * The `where` argument is required — use `db.exec(...)` or model query builder for bulk updates.
     */
    update(patch, where) {
        validateKeys(this.#schema, this.table, patch, this.#columnNames);
        // Explicit `undefined` means "not patched" (matching the PatchOf type) —
        // never bind it, node:sqlite would reject it with an opaque TypeError.
        const patchEntries = Object.entries(patch).filter(([, v]) => v !== undefined);
        const patchKeys = patchEntries.map(([k]) => k);
        if (patchKeys.length === 0)
            return 0;
        const setClause = patchKeys.map((k) => `${quoteIdent(k)} = ?`).join(', ');
        const patchValues = patchEntries.map(([, v]) => v);
        const qb = new QueryBuilder(this.#exec, this.table);
        qb.where(where);
        const { clause, params } = qb.buildWhere();
        if (!clause) {
            throw new Error('update() requires a WHERE condition. Use db.exec() for bulk updates.');
        }
        const updateSql = `UPDATE ${quoteIdent(this.table)} SET ${setClause} ${clause}`;
        const stmt = this.#exec.prepare(updateSql);
        const result = stmt.run(...patchValues, ...params);
        return Number(result.changes);
    }
    // ---- DELETE ----
    /**
     * Delete rows matching the condition. Returns the number of deleted rows.
     * The `where` argument is required.
     */
    delete(where) {
        const qb = new QueryBuilder(this.#exec, this.table);
        qb.where(where);
        const { clause, params } = qb.buildWhere();
        if (!clause) {
            throw new Error('delete() requires a WHERE condition. Use db.exec() for bulk deletes.');
        }
        const stmt = this.#exec.prepare(`DELETE FROM ${quoteIdent(this.table)} ${clause}`);
        const result = stmt.run(...params);
        return Number(result.changes);
    }
    /**
     * Delete all rows in the table. Returns the number of deleted rows.
     *
     * Explicit escape hatch — unlike `delete()`, no WHERE is required. Use for
     * test resets or full-table cleanup. (Deleting all rows never drops the
     * table or resets AUTOINCREMENT sequences.)
     */
    deleteAll() {
        const stmt = this.#exec.prepare(`DELETE FROM ${quoteIdent(this.table)}`);
        const result = stmt.run();
        return Number(result.changes);
    }
    // ---- COUNT / EXISTS ----
    /**
     * Count rows matching the optional condition.
     */
    count(where) {
        const qb = this.query();
        if (where !== undefined)
            qb.where(where);
        return qb.count();
    }
    /**
     * Check if at least one row matches the condition.
     * Uses a LIMIT 1 query — faster than count() on large tables.
     */
    exists(where) {
        // SELECT 1 ... LIMIT 1 — never materialize the row (or a BLOB column)
        // just to answer a boolean question.
        return this.query().select(raw('1')).where(where).first() !== undefined;
    }
    // ---- Query builder ----
    /**
     * Get a fluent QueryBuilder for this table.
     */
    query() {
        return new QueryBuilder(this.#exec, this.table);
    }
}

/**
 * Migration utilities — file loader and runner helpers.
 *
 * Core migration logic lives in `Sqlo.migrate()` and `Sqlo.migrationStatus()`.
 * This module provides the file‑based loader.
 */
const _require = createRequire(import.meta.url);
// ---------------------------------------------------------------------------
// Migration primitives (pure)
//
// The version-table schema and pending computation are shared between the
// synchronous `Sqlo.migrate()` / `Sqlo.migrationStatus()` and the async
// `AsyncSqlo` wrapper, which reuses the exact same SQL. Only the transaction
// wrapping differs: sync Sqlo uses its SAVEPOINT machinery directly, while
// AsyncSqlo delegates to worker txBegin/txCommit/txRollback primitives.
// ---------------------------------------------------------------------------
/**
 * The version table reference for a schema. `'main'` keeps the historical
 * bare name (`_sqlo_migrations`) so existing databases keep their migration
 * history; any other schema is an attached database and is quoted explicitly.
 */
function migrationTableRef(schema) {
    return schema === 'main'
        ? '"_sqlo_migrations"'
        : `${quoteIdent(schema)}."_sqlo_migrations"`;
}
/**
 * CREATE TABLE IF NOT EXISTS for the version table in the given schema.
 */
function ensureMigrationTableSql(schema) {
    return `CREATE TABLE IF NOT EXISTS ${migrationTableRef(schema)} (
    "name" TEXT PRIMARY KEY NOT NULL,
    "applied_at" TEXT NOT NULL,
    "checksum" TEXT
  )`;
}
/**
 * SELECT 1 when the version table exists in the given schema. Lets
 * `migrationStatus()` report status without creating the table as a side
 * effect of a read-only call.
 */
function migrationTableExistsSql(schema) {
    return `SELECT 1 AS "ok" FROM ${quoteIdent(schema)}.sqlite_master WHERE type = 'table' AND name = '_sqlo_migrations'`;
}
/** Columns of the version table — used to add `checksum` to legacy tables. */
function migrationTableInfoSql(schema) {
    return `PRAGMA ${quoteIdent(schema)}.table_info("_sqlo_migrations")`;
}
/** Add the checksum column to a version table created before checksums. */
function ensureMigrationChecksumColumnSql(schema) {
    return `ALTER TABLE ${migrationTableRef(schema)} ADD COLUMN "checksum" TEXT`;
}
function getAppliedMigrationsSql(schema) {
    return `SELECT "name", "applied_at" FROM ${migrationTableRef(schema)} ORDER BY "name"`;
}
/** Applied names with their stored checksums (null for legacy rows). */
function getAppliedChecksumsSql(schema) {
    return `SELECT "name", "checksum" FROM ${migrationTableRef(schema)}`;
}
/** Backfill a legacy row's checksum once the migration definition is known. */
function backfillChecksumSql(schema) {
    return `UPDATE ${migrationTableRef(schema)} SET "checksum" = ? WHERE "name" = ? AND "checksum" IS NULL`;
}
/**
 * INSERT recording an applied migration.
 */
function insertMigrationRecordSql(schema) {
    return `INSERT INTO ${migrationTableRef(schema)} ("name", "applied_at", "checksum") VALUES (?, ?, ?)`;
}
/**
 * Stable content checksum for a migration. SQL is hashed verbatim; a
 * callback migration is hashed via its source text (best effort — a closure
 * can change behaviour without changing source, but the common case is
 * detected).
 */
function migrationChecksum(migration) {
    const up = typeof migration.up === 'string' ? migration.up : String(migration.up);
    const down = migration.down === undefined
        ? ''
        : typeof migration.down === 'string' ? migration.down : String(migration.down);
    return createHash('sha256')
        .update(migration.name)
        .update('\0')
        .update(up)
        .update('\0')
        .update(down)
        .digest('hex');
}
/**
 * The subset of `migrations` not yet present in `applied`, preserving order.
 */
function computePending(migrations, applied) {
    return migrations.filter((m) => !applied.has(m.name));
}
/**
 * Synchronously load migrations from a directory.
 *
 * - `.sql` files: treated as up‑only migrations (the entire file content is the SQL).
 * - `.mjs` / `.js` / `.cjs` files: must default‑export a `MigrationDef` or an array of `MigrationDef`.
 *
 * Files are sorted alphabetically by name.
 */
function loadMigrationsSync(dir) {
    const absDir = resolve(dir);
    const entries = readdirSync(absDir, { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => e.name)
        .sort();
    const migrations = [];
    for (const entry of entries) {
        const ext = entry.split('.').pop()?.toLowerCase();
        const name = entry.replace(/\.\w+$/, '');
        const fullPath = resolve(absDir, entry);
        if (ext === 'sql') {
            const sql = readFileSync(fullPath, 'utf-8');
            migrations.push({ name, up: sql });
        }
        else if (ext === 'js' || ext === 'cjs' || ext === 'mjs') {
            if (ext === 'mjs') {
                throw new Error(`Cannot load .mjs migration synchronously: "${entry}". ` +
                    'Use loadMigrations() (async) instead.');
            }
            let mod;
            try {
                mod = _require(fullPath);
            }
            catch (err) {
                const code = err.code;
                // Node < 22.12 throws ERR_REQUIRE_ESM for any ESM file. Modern Node
                // require()s ESM without top-level await, and throws
                // ERR_REQUIRE_ASYNC_MODULE when it has top-level await. Map both.
                if (code === 'ERR_REQUIRE_ESM' || code === 'ERR_REQUIRE_ASYNC_MODULE') {
                    throw new Error(`Cannot load ESM migration "${entry}" synchronously. Use loadMigrations() (async) instead.`, { cause: err });
                }
                throw err;
            }
            const result = mod.default ?? mod;
            if (Array.isArray(result)) {
                migrations.push(...result);
            }
            else {
                migrations.push(result);
            }
        }
    }
    return migrations;
}
/**
 * Asynchronously load migrations from a directory using `import()`.
 *
 * Handles `.sql`, `.mjs`, `.js`, and `.cjs` files.
 */
async function loadMigrations(dir) {
    const absDir = resolve(dir);
    const entries = (await readdir(absDir, { withFileTypes: true }))
        .filter((e) => e.isFile())
        .map((e) => e.name)
        .sort();
    const migrations = [];
    for (const entry of entries) {
        const ext = entry.split('.').pop()?.toLowerCase();
        const name = entry.replace(/\.\w+$/, '');
        const fullPath = resolve(absDir, entry);
        if (ext === 'sql') {
            const sql = await readFile(fullPath, 'utf-8');
            migrations.push({ name, up: sql });
        }
        else if (ext === 'js' || ext === 'mjs' || ext === 'cjs') {
            const absUrl = pathToFileURL(fullPath).href;
            const mod = await import(absUrl);
            const result = mod.default ?? mod;
            if (Array.isArray(result)) {
                migrations.push(...result);
            }
            else {
                migrations.push(result);
            }
        }
    }
    return migrations;
}

// ---------------------------------------------------------------------------
// SQLite error classification
//
// node:sqlite surfaces errors as plain `Error` objects carrying SQLite
// extended result codes on `errcode` / `errstr` (plus a `code` of
// `ERR_SQLITE_ERROR` for every SQLite failure). Sqlo deliberately does NOT
// wrap or re-map these errors (the founding spec says expose SQLite
// behaviour, never simulate it). Instead it provides narrow type guards so
// application code can branch on the actual SQLite result code.
// ---------------------------------------------------------------------------
/** SQLite result codes (subset — the ones application code branches on). */
const SQLITE = {
    /** SQLITE_ERROR — generic SQL error or missing database. */
    ERROR: 1,
    /** SQLITE_BUSY — the database file is locked (another connection is writing). */
    BUSY: 5,
    /** SQLITE_LOCKED — a table in the database is locked. */
    LOCKED: 6,
    /** SQLITE_READONLY — attempt to write a readonly database. */
    READONLY: 8,
    /** SQLITE_INTERRUPT — operation interrupted by `interrupt()`. */
    INTERRUPT: 9,
    /** SQLITE_CORRUPT — the database file is corrupt. */
    CORRUPT: 11,
    /** SQLITE_FULL — disk full. */
    FULL: 13,
    /** SQLITE_CONSTRAINT — a UNIQUE / NOT NULL / CHECK / FK constraint failed. */
    CONSTRAINT: 19,
};
/**
 * Type guard — is this an error caused by the database being locked
 * (`SQLITE_BUSY`, errcode 5)? SQLite is single-writer (see README); a busy
 * error means another connection holds the write lock. In production this is
 * the signal to back off and retry.
 */
function isBusyError(e) {
    if (typeof e !== 'object' || e === null)
        return false;
    const err = e;
    if (typeof err.errcode === 'number' && (err.errcode & 0xff) === SQLITE.BUSY)
        return true;
    if (err.errcode !== undefined)
        return false;
    // Fallback: node:sqlite always sets errcode for SQLite failures, but be
    // defensive about messages from other layers. Only match the BUSY message —
    // "table X is locked" is SQLITE_LOCKED (a different condition).
    const msg = err.message ?? '';
    return /database is locked/i.test(msg);
}
/**
 * Type guard — is this a constraint violation (`SQLITE_CONSTRAINT`, errcode
 * 19)? Covers UNIQUE, NOT NULL, CHECK and foreign-key violations.
 */
function isConstraintError(e) {
    if (typeof e !== 'object' || e === null)
        return false;
    const err = e;
    if (typeof err.errcode === 'number' && (err.errcode & 0xff) === SQLITE.CONSTRAINT) {
        return true;
    }
    if (err.errcode !== undefined)
        return false;
    const msg = err.message ?? '';
    return /constraint failed/i.test(msg);
}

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
 * Parameter binding normalization.
 *
 * node:sqlite rejects `boolean` values ("Provided value cannot be bound..."),
 * but `BOOLEAN` is a documented column type in this ORM (stored as INTEGER
 * per SQLite type affinity). Coerce at the binding boundary so `true`/`false`
 * work everywhere — inserts, updates, where clauses — instead of surfacing an
 * opaque driver error. All other values pass through untouched.
 */
function toBindable(value) {
    if (typeof value === 'boolean')
        return value ? 1 : 0;
    return value;
}
function toBindables(params) {
    // Hot path: the overwhelming majority of statements have no booleans.
    // Avoid allocating a new array unless a coercion is actually required.
    let hasBoolean = false;
    for (const param of params) {
        if (typeof param === 'boolean') {
            hasBoolean = true;
            break;
        }
    }
    if (!hasBoolean)
        return params;
    return params.map(toBindable);
}

/**
 * Sqlo — the core class wrapping a `node:sqlite` DatabaseSync instance.
 */
/**
 * Runtime whitelist for `journalMode` — it is interpolated into a PRAGMA.
 * Exported so the async layer validates exactly the same set.
 */
const JOURNAL_MODES = new Set([
    'DELETE', 'TRUNCATE', 'PERSIST', 'MEMORY', 'WAL', 'OFF',
]);
/** Older SQLite bindings silently ignored constructor options such as readBigInts. */
function assertSqliteRuntime() {
    const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
    if (major === 22 && minor >= 18 || major === 24 && minor >= 4 || major > 24)
        return;
    throw new Error(`Unsupported Node.js ${process.versions.node}: Sqlo requires Node 22.x from 22.18.0, or 24.4.0 and later.`);
}
/** Narrow an unknown value to a supported journal mode. */
function isSqliteJournalMode(value) {
    return typeof value === 'string' && JOURNAL_MODES.has(value);
}
// ---------------------------------------------------------------------------
// Sqlo class
// ---------------------------------------------------------------------------
/**
 * The Sqlo ORM — a thin, synchronous wrapper over a `node:sqlite`
 * `DatabaseSync` connection.
 *
 * Provides typed models (`define`), parameter-bound query helpers
 * (`all` / `get` / `run`), transactions, SQL-file migrations, and raw access
 * to the underlying instance. SQLite-only, zero native dependencies.
 */
class Sqlo {
    #db;
    #options;
    #baseColumns;
    /**
     * Every model defined on this connection, in definition order. A list (not a
     * name→model map) so that re-defining a table — e.g. after `close()` +
     * `open()` — never silently drops an earlier definition from syncAll().
     * The generated DDL is `IF NOT EXISTS`, so repeats are harmless.
     */
    #models = [];
    #closed = false;
    /** LRU cache of prepared statements, most-recently used last. */
    #statements = new Map();
    #maxStatements;
    /** True when `journalMode` was passed explicitly (including `DELETE`). */
    #journalModeExplicit;
    /** Index names already declared on this connection: name → schema/table. */
    #indexOwners = new Map();
    /** Re-entry guard: prevents an `onLog` callback from triggering new log events. */
    #logging = false;
    /**
     * Open (or create) a SQLite database.
     *
     * ```ts
     * const db = new Sqlo({ path: ':memory:' });
     * const db = new Sqlo({ path: './app.db' });
     * ```
     */
    constructor(options = {}) {
        assertSqliteRuntime();
        const opts = typeof options === 'string' ? { path: options } : { ...options };
        const path = opts.path ?? ':memory:';
        if (opts.journalMode !== undefined && !isSqliteJournalMode(opts.journalMode)) {
            throw new Error(`Invalid journalMode: "${String(opts.journalMode)}". ` +
                `Expected one of: ${[...JOURNAL_MODES].join(', ')}.`);
        }
        const busyTimeout = opts.busyTimeout ?? 5000;
        if (!Number.isInteger(busyTimeout) || busyTimeout < 0) {
            throw new Error(`Invalid busyTimeout: ${String(opts.busyTimeout)}. Expected an integer >= 0.`);
        }
        const statementCache = opts.statementCache ?? 128;
        if (!Number.isInteger(statementCache) || statementCache < 0) {
            throw new Error(`Invalid statementCache: ${String(opts.statementCache)}. Expected an integer >= 0.`);
        }
        this.#maxStatements = statementCache;
        this.#journalModeExplicit = opts.journalMode !== undefined;
        this.#options = {
            path,
            open: opts.open ?? true,
            readBigInts: opts.readBigInts ?? false,
            enableForeignKeyConstraints: opts.enableForeignKeyConstraints ?? true,
            enableDoubleQuotedStringLiterals: opts.enableDoubleQuotedStringLiterals ?? false,
            allowExtension: opts.allowExtension ?? false,
            // 5000ms — the README-documented default and the production-sane choice:
            // SQLite's own default is 0, which makes any concurrent writer fail
            // with SQLITE_BUSY instantly. Callers who want the raw fail-fast
            // behaviour can pass `busyTimeout: 0` explicitly.
            busyTimeout,
            journalMode: opts.journalMode ?? 'DELETE',
            statementCache,
            logLevel: opts.logLevel ?? 'warn',
            ...(opts.onLog !== undefined ? { onLog: opts.onLog } : {}),
        };
        this.#baseColumns = opts.baseColumns ?? {};
        this.#db = new DatabaseSync(path, {
            open: this.#options.open,
            readBigInts: this.#options.readBigInts,
            enableForeignKeyConstraints: this.#options.enableForeignKeyConstraints,
            enableDoubleQuotedStringLiterals: this.#options.enableDoubleQuotedStringLiterals,
            allowExtension: this.#options.allowExtension,
        });
        if (this.#options.open) {
            if (this.#options.busyTimeout > 0) {
                this.#db.exec(`PRAGMA busy_timeout = ${this.#options.busyTimeout}`);
            }
            // An explicit journal mode — including DELETE — is always applied:
            // the mode is persisted in the file, so a no-op here would leave a
            // WAL database in WAL when the caller asked for DELETE.
            if (this.#journalModeExplicit) {
                this.#db.exec(`PRAGMA journal_mode = ${this.#options.journalMode}`);
            }
            this.#log('connection', `open database ${path === ':memory:' ? '(in-memory)' : path}`, {
                detail: `journalMode=${this.#options.journalMode}, fk=${this.#options.enableForeignKeyConstraints}`,
            });
        }
    }
    // ---- Raw access ----
    /**
     * Returns the raw `node:sqlite` DatabaseSync instance for direct use.
     */
    raw() {
        return this.#db;
    }
    // ---- Connection state & introspection ----
    /**
     * Whether the underlying database connection is still open.
     *
     * Useful for lifecycle management (e.g. checking a cached instance from a
     * `MultiSqlo` pool, or a worker-owned instance) before using it.
     */
    get isOpen() {
        return this.#db.isOpen;
    }
    /**
     * The SQLite library version (e.g. `3.46.0`).
     */
    get version() {
        this.#ensureOpen();
        const row = this.#prepareCached('SELECT sqlite_version() AS v').get();
        return row.v;
    }
    /**
     * All attached databases with their schema name and backing file path.
     *
     * The first entry is always `main`. Attached databases (via `attach()`) are
     * listed after it. In-memory databases (`:memory:`) report an empty file path.
     *
     * Rows are normalized to plain objects (node:sqlite returns null-prototype rows).
     *
     * @example
     * db.databaseList()
     * // → [{ name: 'main', file: '/private/tmp/app.db' },
     * //    { name: 'audit', file: '/private/tmp/audit.db' }]
     */
    databaseList() {
        this.#ensureOpen();
        const rows = this.#prepareCached('PRAGMA database_list').all();
        return rows.map((r) => ({ name: r.name, file: r.file }));
    }
    /**
     * Check whether a table exists (optionally in a specific attached schema).
     *
     * Lightweight alternative to `reflectTableSchema` when you only need an
     * existence check — e.g. before `sync()`/`migrate()`, or in setup logic.
     *
     * @param name Table name, optionally `schema.table` (e.g. `'audit.logs'`).
     */
    tableExists(name) {
        this.#ensureOpen();
        let schema;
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
        const row = this.#prepareCached(sql).get(table);
        return row !== undefined;
    }
    /**
     * Create an online backup of the current database to another file.
     *
     * Uses SQLite's `VACUUM INTO` (available since SQLite 3.27), which takes a
     * consistent snapshot even while the database is in use. The target path is
     * parameter-bound. Useful for pre-migration snapshots, scheduled backups, or
     * per-user backups in a `MultiSqlo` setup.
     *
     * @param target File path of the backup to create.
     */
    backup(target) {
        this.#ensureOpen();
        if (this.#txDepth > 0) {
            throw new Error('backup() cannot run inside a transaction — SQLite cannot VACUUM inside a transaction.');
        }
        const started = performance.now();
        this.#prepareCached('VACUUM INTO ?').run(target);
        this.#log('connection', `backup to ${target}`, { detail: `took ${(performance.now() - started).toFixed(1)}ms` });
    }
    // ---- Low-level helpers ----
    /**
     * Execute a SQL string directly (no parameter binding).
     */
    exec(sql) {
        this.#ensureOpen();
        const started = performance.now();
        this.#db.exec(sql);
        // Node 22's cached StatementSync does not always re-expand `SELECT *`
        // after DDL, so drop the cache whenever the schema may have changed.
        if (SCHEMA_MUTATION_RE.test(sql))
            this.#statements.clear();
        this.#log('query', `exec: ${sql}`, { sql, durationMs: performance.now() - started });
    }
    /**
     * Prepare a statement and return all rows.
     */
    all(sql, ...params) {
        this.#ensureOpen();
        const started = performance.now();
        const stmt = this.#prepareCached(sql);
        const rows = plainRows(stmt.all(...toBindables(params)));
        this.#log('query', `all: ${sql}`, { sql, params, durationMs: performance.now() - started });
        return rows;
    }
    /**
     * Prepare a statement and return the first row, or undefined.
     */
    get(sql, ...params) {
        this.#ensureOpen();
        const started = performance.now();
        const stmt = this.#prepareCached(sql);
        const row = plainRow(stmt.get(...toBindables(params)));
        this.#log('query', `get: ${sql}`, { sql, params, durationMs: performance.now() - started });
        return row;
    }
    /**
     * Prepare a statement, execute it, and return the result info.
     */
    run(sql, ...params) {
        this.#ensureOpen();
        const started = performance.now();
        const stmt = this.#prepareCached(sql);
        const result = stmt.run(...toBindables(params));
        if (SCHEMA_MUTATION_RE.test(sql))
            this.#statements.clear();
        this.#log('query', `run: ${sql}`, { sql, params, durationMs: performance.now() - started });
        return result;
    }
    /**
     * Implement the Executor interface for QueryBuilder / Model.
     */
    prepare(sql) {
        this.#ensureOpen();
        const stmt = this.#prepareCached(sql);
        const self = this;
        return {
            all(...params) {
                const started = performance.now();
                const rows = plainRows(stmt.all(...toBindables(params)));
                self.#log('query', `all: ${sql}`, { sql, params, durationMs: performance.now() - started });
                return rows;
            },
            get(...params) {
                const started = performance.now();
                const row = plainRow(stmt.get(...toBindables(params)));
                self.#log('query', `get: ${sql}`, { sql, params, durationMs: performance.now() - started });
                return row;
            },
            run(...params) {
                const started = performance.now();
                const result = stmt.run(...toBindables(params));
                self.#log('query', `run: ${sql}`, { sql, params, durationMs: performance.now() - started });
                return result;
            },
        };
    }
    // ---- Behaviour logging ----
    /**
     * Emit a behaviour log entry through the configured `onLog` window,
     * filtered by `logLevel`. No-op when no window is configured.
     *
     * Re-entrancy guard: while `onLog` is executing, any further `#log` calls
     * are dropped. This prevents an `onLog` callback that itself performs
     * database operations (e.g. writing logs to a table) from recursively
     * triggering new log events.
     */
    #log(event, message, fields) {
        const onLog = this.#options.onLog;
        if (!onLog)
            return;
        if (this.#logging)
            return; // drop nested events — never recurse
        const level = fields?.level ?? 'info';
        if (!shouldLog(level, this.#options.logLevel))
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
        this.#logging = true;
        try {
            onLog(entry);
        }
        catch {
            // A user log handler must never break the database operation.
        }
        finally {
            this.#logging = false;
        }
    }
    // ---- Transaction ----
    #txDepth = 0;
    /**
     * Run a function inside a transaction.
     * Nested transactions use SAVEPOINT / RELEASE.
     *
     * ```ts
     * db.transaction(() => {
     *   db.exec('INSERT ...');
     * });
     * ```
     *
     * Production concurrency: SQLite is single-writer, so concurrent writers can
     * hit `SQLITE_BUSY`. Pass `{ retry: n }` to automatically re-run the whole
     * transaction (from a fresh `BEGIN`) with exponential backoff when the
     * database is locked. Other errors propagate immediately. Retries only apply
     * to top-level transactions — a nested (SAVEPOINT) transaction belongs to an
     * outer one and is never retried.
     *
     * @example
     * db.transaction(() => {
     *   orders.insert({ ... });
     * }, { retry: 5 });
     */
    transaction(fn, options) {
        this.#ensureOpen();
        // Nested transactions (SAVEPOINT) are never retried — they share the outer
        // transaction's fate and can't be re-entered independently.
        if (this.#txDepth > 0 || (options?.retry ?? 0) <= 0) {
            return this.#transactionOnce(fn);
        }
        const maxRetries = options.retry;
        let attempt = 0;
        for (;;) {
            try {
                return this.#transactionOnce(fn);
            }
            catch (err) {
                if (!isBusyError(err) || attempt >= maxRetries)
                    throw err;
                attempt++;
                this.#log('transaction', `retry transaction (attempt ${attempt}/${maxRetries}) after SQLITE_BUSY`, {
                    detail: `backoff delay computed for attempt ${attempt}`,
                    level: 'warn',
                });
                // Exponential backoff: 50ms, 100ms, 200ms, ...
                const delay = 50 * 2 ** (attempt - 1);
                // Synchronous sleep via Atomics.wait — legal on Node's main thread (only
                // browsers restrict it to workers). We must not use a bare empty spin
                // loop here: rollup tree-shakes it out of the bundle as a side-effect-
                // free statement, which silently removes the backoff from `dist`. 
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
            }
        }
    }
    #transactionOnce(fn, mode = 'DEFERRED') {
        this.#ensureOpen();
        const entryDepth = this.#txDepth;
        const isTop = entryDepth === 0;
        if (isTop) {
            // BEGIN IMMEDIATE acquires the write lock up front (used by migrate()).
            this.#db.exec(mode === 'IMMEDIATE' ? 'BEGIN IMMEDIATE' : 'BEGIN');
            this.#log('transaction', mode === 'IMMEDIATE' ? 'BEGIN IMMEDIATE transaction' : 'BEGIN transaction');
        }
        else {
            this.#db.exec(`SAVEPOINT "sqlo_sp_${entryDepth}"`);
            this.#log('transaction', `BEGIN SAVEPOINT (depth ${entryDepth})`);
        }
        this.#txDepth = entryDepth + 1;
        let result;
        try {
            result = fn();
            // Guard the classic misuse: an async callback resolves AFTER this method
            // has returned, so awaiting inside it would silently run outside the
            // (already committed) transaction. Fail loudly instead.
            if (result !== null && typeof result === 'object' &&
                typeof result.then === 'function') {
                throw new TypeError('Sqlo.transaction() received an async callback (returned a Promise). ' +
                    'The synchronous API cannot keep a transaction open across awaits — ' +
                    'use AsyncSqlo.transaction() instead.');
            }
        }
        catch (err) {
            try {
                if (isTop) {
                    this.#db.exec('ROLLBACK');
                    this.#log('transaction', 'ROLLBACK transaction', { level: 'warn' });
                }
                else {
                    this.#db.exec(`ROLLBACK TO SAVEPOINT "sqlo_sp_${entryDepth}"`);
                    // ROLLBACK TO keeps the savepoint on the stack; RELEASE pops it.
                    // Without this, a transaction that retries nested work would
                    // accumulate savepoints for the life of the outer transaction.
                    this.#db.exec(`RELEASE SAVEPOINT "sqlo_sp_${entryDepth}"`);
                    this.#log('transaction', `ROLLBACK TO SAVEPOINT (depth ${entryDepth})`, { level: 'warn' });
                }
            }
            catch {
                // The rollback itself failed (e.g. the failing statement already
                // aborted the transaction). Never let that mask the original error.
            }
            finally {
                // Always restore the depth exactly once, whatever the rollback did.
                this.#txDepth = entryDepth;
            }
            throw err;
        }
        // fn succeeded — finish the transaction. If COMMIT/RELEASE itself fails
        // (SQLITE_BUSY, deferred FK, disk full, ...) SQLite leaves the transaction
        // open; roll it back and restore the depth so the connection is never left
        // inside an orphaned transaction that would silently swallow later writes.
        try {
            if (isTop) {
                this.#db.exec('COMMIT');
                this.#log('transaction', 'COMMIT transaction');
            }
            else {
                this.#db.exec(`RELEASE SAVEPOINT "sqlo_sp_${entryDepth}"`);
                this.#log('transaction', `RELEASE SAVEPOINT (depth ${entryDepth})`);
            }
        }
        catch (err) {
            try {
                if (isTop) {
                    this.#db.exec('ROLLBACK');
                    this.#log('transaction', 'ROLLBACK transaction after failed COMMIT', { level: 'warn' });
                }
                else {
                    this.#db.exec(`ROLLBACK TO SAVEPOINT "sqlo_sp_${entryDepth}"`);
                    this.#db.exec(`RELEASE SAVEPOINT "sqlo_sp_${entryDepth}"`);
                    this.#log('transaction', `ROLLBACK TO SAVEPOINT (depth ${entryDepth}) after failed RELEASE`, { level: 'warn' });
                }
            }
            catch {
                // Best effort — the original COMMIT/RELEASE error is what matters.
            }
            this.#txDepth = entryDepth;
            throw err;
        }
        this.#txDepth = entryDepth;
        return result;
    }
    // ---- Multiple databases (ATTACH / DETACH) ----
    /**
     * Attach another SQLite database file to this connection.
     *
     * After attaching, its tables are addressable with a `schema.table` name:
     *
     * ```ts
     * db.attach('./data/aux.db', 'aux');
     * const model = db.define({ name: 'aux.items', columns: { ... } });
     * ```
     *
     * The database name (`aux`) is validated as a safe identifier; the file
     * path is passed as a bound parameter (never concatenated).
     */
    attach(path, name) {
        this.#ensureOpen();
        // The schema name cannot be a bound parameter — validate it. `quoteIdent`
        // rejects invalid identifiers; we additionally reject dotted names because
        // ATTACH AS expects a single, dot-free database name.
        if (name.includes('.')) {
            throw new Error(`Invalid database name: "${name}". ATTACH requires a plain name without dots.`);
        }
        const ident = quoteIdent(name);
        // The schema name cannot be a bound parameter — it's an identifier, so
        // it is validated and quoted; the file path is always bound.
        this.#prepareCached(`ATTACH DATABASE ? AS ${ident}`).run(path);
        // Schema names can be reused; never hand out a statement bound to the
        // previous attachment.
        this.#statements.clear();
        this.#log('connection', `ATTACH database "${name}" from ${path}`);
    }
    /**
     * Detach a previously attached database. Its schema name becomes
     * unavailable for further queries.
     */
    detach(name) {
        this.#ensureOpen();
        this.#db.exec(`DETACH DATABASE ${quoteIdent(name)}`);
        this.#statements.clear();
        this.#log('connection', `DETACH database "${name}"`);
    }
    // ---- Schema & Model ----
    /**
     * Define a model for a table.
     *
     * ```ts
     * const users = db.define({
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
    define(schema) {
        this.#ensureOpen();
        // Merge the connection-wide base columns into this schema (schema's own
        // columns win on name collisions) before validation and DDL generation.
        const merged = this.#withBaseColumns(schema);
        // Validate the schema
        const { errors, warnings } = validateSchema(merged);
        if (errors.length > 0) {
            throw new Error(`Invalid schema for table "${merged.name}":\n  ${errors.join('\n  ')}`);
        }
        for (const warning of warnings) {
            process.emitWarning(warning, { code: 'SQLO_SCHEMA_WARNING' });
        }
        // Foreign keys: warn when the schema declares references but the
        // connection has foreign-key enforcement disabled — the declared
        // ON DELETE / ON UPDATE actions would silently not fire.
        if (!this.#options.enableForeignKeyConstraints && schemaHasReferences(merged)) {
            process.emitWarning(`Table "${merged.name}" declares foreign key references but the connection has ` +
                'foreign key enforcement disabled (enableForeignKeyConstraints: false). ' +
                'ON DELETE / ON UPDATE actions will NOT fire. Enable the option to enforce them.', { code: 'SQLO_FOREIGN_KEYS_DISABLED' });
        }
        registerIndexes(merged, this.#indexOwners);
        const model = new Model(this, merged);
        this.#models.push(model);
        this.#log('schema', `define model for "${merged.name}"`, {
            detail: `${Object.keys(merged.columns).length} columns, ${merged.indexes?.length ?? 0} indexes`,
        });
        return model;
    }
    #withBaseColumns(schema) {
        const base = this.#baseColumns;
        if (Object.keys(base).length === 0)
            return schema;
        return { ...schema, columns: { ...base, ...schema.columns } };
    }
    /**
     * Create all defined tables and indexes.
     */
    syncAll() {
        this.#ensureOpen();
        for (const model of this.#models) {
            model.sync();
        }
    }
    // ---- Migration ----
    /**
     * Run pending migrations.
     * Returns the list of newly applied migrations.
     *
     * By default migrations are tracked against the main database. Pass
     * `{ schema: 'aux' }` to manage the migrations of an attached database —
     * the version table is created inside that schema, so each database keeps
     * an independent migration history.
     *
     * ```ts
     * db.attach('./audit.db', 'audit');
     * db.migrate(auditMigrations, { schema: 'audit' });
     * ```
     */
    migrate(migrations, options) {
        this.#ensureOpen();
        const schema = options?.schema ?? 'main';
        // Duplicate names would make the second migration silently skip (the
        // version table already records the first one as applied).
        const seen = new Set();
        for (const m of migrations) {
            if (typeof m.name !== 'string' || m.name.length === 0) {
                throw new Error('Every migration must have a non-empty name.');
            }
            if (seen.has(m.name)) {
                throw new Error(`Duplicate migration name: "${m.name}".`);
            }
            seen.add(m.name);
        }
        this.#ensureMigrationTable(schema);
        this.#ensureMigrationChecksumColumn(schema);
        const applied = this.#getAppliedMigrations(schema);
        const storedChecksums = this.#getAppliedChecksums(schema);
        // Drift detection: reject an edited migration before running anything.
        // Rows written before checksums existed are backfilled once (best effort).
        for (const m of migrations) {
            if (!applied.has(m.name))
                continue;
            const current = migrationChecksum(m);
            const stored = storedChecksums.get(m.name);
            if (stored === null || stored === undefined) {
                this.#backfillChecksum(m.name, current, schema);
            }
            else if (stored !== current) {
                throw new Error(`Migration "${m.name}" changed after it was applied (checksum mismatch). ` +
                    'Applied migrations must stay immutable.');
            }
        }
        const pending = computePending(migrations, applied);
        const freshlyApplied = [];
        for (const m of pending) {
            // Each migration gets its own transaction (or a SAVEPOINT inside an
            // outer one). BEGIN IMMEDIATE makes two processes racing to migrate the
            // same database serialize on the write lock; re-checking inside the
            // transaction closes the window where the other process committed while
            // we were waiting for the lock.
            let alreadyApplied = false;
            try {
                this.#transactionOnce(() => {
                    if (this.#getAppliedMigrations(schema).has(m.name)) {
                        alreadyApplied = true;
                        return;
                    }
                    this.#applyMigration(m, schema);
                }, 'IMMEDIATE');
            }
            catch (err) {
                this.#log('migrate', `migration "${m.name}" failed`, { detail: `schema "${schema}"`, level: 'error' });
                const scope = this.#txDepth === 0 ? 'transaction rolled back' : 'rolled back to savepoint';
                throw new Error(`Migration "${m.name}" failed (${scope}).`, { cause: err });
            }
            if (alreadyApplied) {
                this.#log('migrate', `migration "${m.name}" already applied by another process`, {
                    detail: `schema "${schema}"`,
                    level: 'warn',
                });
            }
            else {
                freshlyApplied.push(m);
                this.#log('migrate', `applied migration "${m.name}"`, { detail: `schema "${schema}"` });
            }
        }
        if (freshlyApplied.length > 0) {
            this.#log('migrate', `applied ${freshlyApplied.length} migration(s)`, { detail: `schema "${schema}"` });
        }
        else {
            this.#log('migrate', 'no pending migrations', { detail: `schema "${schema}"` });
        }
        return freshlyApplied;
    }
    /**
     * List all migrations with their applied status.
     * Pass `{ schema }` to inspect an attached database's migration history.
     */
    migrationStatus(migrations, options) {
        this.#ensureOpen();
        const schema = options?.schema ?? 'main';
        // Read-only: do NOT create the version table here — a status query must
        // not mutate the database.
        const applied = this.#migrationTableExists(schema)
            ? this.#getAppliedMigrations(schema)
            : new Map();
        return migrations.map((m) => ({
            name: m.name,
            appliedAt: applied.get(m.name) ?? null,
        }));
    }
    // ---- Close ----
    /**
     * Close the database connection.
     */
    close() {
        if (this.#txDepth > 0) {
            // Letting the driver abort the transaction here would leave the
            // caller's `transaction()` block believing it can still COMMIT — and
            // a reopen would make that COMMIT fail with an opaque SQLite error.
            throw new Error('Cannot close the database inside a transaction — commit or roll back first.');
        }
        if (!this.#closed) {
            // Cached statements are finalized by the driver on close; drop the
            // references so a later open() never hands out a dead statement.
            this.#statements.clear();
            this.#db.close();
            this.#closed = true;
            this.#log('connection', 'close database');
        }
    }
    /**
     * Drop every cached prepared statement. Useful after bulk DDL performed
     * through `raw()` when you want to release statement memory immediately.
     * Statements are re-prepared lazily on next use.
     */
    clearStatementCache() {
        this.#statements.clear();
    }
    /** Number of prepared statements currently cached (0 when disabled). */
    get statementCacheSize() {
        return this.#statements.size;
    }
    /**
     * Open the database connection.
     *
     * Required after constructing with `{ open: false }`; also reopens a
     * connection closed via `close()` (node:sqlite reopens at the path given to
     * the constructor — file contents persist, `:memory:` contents do not).
     * Idempotent: calling it on an already-open connection is a no-op.
     */
    open() {
        if (!this.#db.isOpen) {
            this.#db.open();
            // Statements from the previous connection generation are dead.
            this.#statements.clear();
            // Re-apply connection PRAGMAs — the constructor skips them when opened
            // with `open: false` (node:sqlite rejects exec on a closed connection).
            if (this.#options.busyTimeout > 0) {
                this.#db.exec(`PRAGMA busy_timeout = ${this.#options.busyTimeout}`);
            }
            // Only an explicit journalMode is re-applied; the mode is persisted
            // in the file, so re-running the PRAGMA would surprise a caller who
            // deliberately changed it out-of-band. An explicit DELETE does apply.
            if (this.#journalModeExplicit) {
                this.#db.exec(`PRAGMA journal_mode = ${this.#options.journalMode}`);
            }
            this.#log('connection', `open database ${this.#options.path === ':memory:' ? '(in-memory)' : this.#options.path}`);
        }
        this.#closed = false;
    }
    // ---- Internal ----
    #ensureOpen() {
        if (this.#closed) {
            throw new Error('Database is closed.');
        }
        if (!this.#db.isOpen) {
            // The raw connection may have been closed out-of-band via `raw()`;
            // surface a clear error instead of letting node:sqlite throw opaque
            // "database is not open" errors from an unexpected layer.
            throw new Error('Database connection is not open.');
        }
    }
    /**
     * Return a prepared statement from the per-connection LRU cache, compiling
     * it on first use. Compilation is a substantial part of a small query's
     * cost; reusing the statement is the single largest ORM-level speedup.
     * SQLite transparently re-prepares a cached statement if the schema
     * changes, so DDL through `exec()`/`raw()` stays safe.
     */
    #prepareCached(sql) {
        const cached = this.#statements.get(sql);
        if (cached !== undefined) {
            // LRU touch: delete + set moves the entry to the newest position.
            this.#statements.delete(sql);
            this.#statements.set(sql, cached);
            return cached;
        }
        const statement = this.#db.prepare(sql);
        if (this.#maxStatements > 0) {
            while (this.#statements.size >= this.#maxStatements) {
                // `maxStatements > 0`, so the map is non-empty here.
                this.#statements.delete(this.#statements.keys().next().value);
            }
            this.#statements.set(sql, statement);
        }
        return statement;
    }
    #ensureMigrationTable(schema) {
        this.#db.exec(ensureMigrationTableSql(schema));
    }
    #ensureMigrationChecksumColumn(schema) {
        const columns = this.#prepareCached(migrationTableInfoSql(schema)).all();
        if (columns.some((column) => column.name === 'checksum'))
            return;
        // Version tables created by older versions lack the column; add it
        // once. Nullable, so existing rows stay valid until backfilled.
        // A concurrent migrator may add it between the check and the ALTER —
        // the duplicate-column error is benign in that race.
        try {
            this.#db.exec(ensureMigrationChecksumColumnSql(schema));
            this.#statements.clear();
        }
        catch (err) {
            this.#statements.clear();
            if (!/duplicate column name/i.test(err.message))
                throw err;
        }
    }
    #migrationTableExists(schema) {
        const row = this.#prepareCached(migrationTableExistsSql(schema)).get();
        return row !== undefined;
    }
    #getAppliedMigrations(schema) {
        const rows = this.#prepareCached(getAppliedMigrationsSql(schema)).all();
        const map = new Map();
        for (const row of rows) {
            map.set(row.name, row.applied_at);
        }
        return map;
    }
    #getAppliedChecksums(schema) {
        const rows = this.#prepareCached(getAppliedChecksumsSql(schema)).all();
        const map = new Map();
        for (const row of rows)
            map.set(row.name, row.checksum);
        return map;
    }
    #backfillChecksum(name, checksum, schema) {
        this.#prepareCached(backfillChecksumSql(schema)).run(checksum, name);
    }
    #applyMigration(m, schema) {
        const ts = new Date().toISOString();
        if (typeof m.up === 'string') {
            this.#db.exec(m.up);
        }
        else {
            const result = m.up({ exec: (sql) => this.#db.exec(sql) });
            if (result !== null && typeof result === 'object' &&
                typeof result.then === 'function') {
                // Swallow the async rejection we are about to orphan; the clear
                // synchronous error below is what the caller must see. Recording the
                // migration as applied (the old behaviour) would be a silent lie.
                void result.catch(() => { });
                throw new TypeError(`Migration "${m.name}" returned a Promise from an async up(). ` +
                    'The synchronous Sqlo.migrate() cannot await it — use a synchronous up() or AsyncSqlo.migrate().');
            }
        }
        // Migrations are arbitrary DDL; never reuse a statement prepared against
        // the pre-migration schema (Node 22 can keep a stale SELECT * column list).
        this.#statements.clear();
        this.#prepareCached(insertMigrationRecordSql(schema)).run(m.name, ts, migrationChecksum(m));
    }
}
// ---------------------------------------------------------------------------
// Row normalization
//
// node:sqlite returns rows with a null prototype. The ORM layer normalizes
// them to plain objects for friendlier DX (deep-equal, JSON, spread). Users
// who need the raw objects can go through sqlo.raw().
// ---------------------------------------------------------------------------
/**
 * Heuristic: does this SQL potentially change the schema? Used to invalidate
 * cached statements, because Node 22's cached StatementSync can keep a stale
 * `SELECT *` column list after ALTER TABLE.
 */
const SCHEMA_MUTATION_RE = /\b(?:CREATE|ALTER|DROP)\s+(?:TABLE|INDEX|VIEW|TRIGGER|VIRTUAL)\b|\b(?:VACUUM|ATTACH|DETACH)\b/i;
function plainRow(row) {
    if (row === undefined)
        return undefined;
    return { ...row };
}
function plainRows(rows) {
    return rows.map((r) => ({ ...r }));
}
// ---------------------------------------------------------------------------

/**
 * MultiSqlo — per-user database isolation for multi-tenant applications.
 *
 * Each user (tenant) gets their own independent SQLite database file and a
 * dedicated Sqlo connection. Data is fully isolated — nothing is shared
 * across users.
 *
 * ```ts
 * const pool = new MultiSqlo({
 *   dir: './data',
 *   migrations: [/* baseline schema for every new user's database *\/],
 * });
 *
 * const userDb = pool.for('user-123');   // cached; created + migrated on first access
 * const posts = userDb.define({ name: 'posts', ... });
 * ```
 */
const USER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/**
 * Per-user database manager for multi-tenant applications.
 *
 * Each user (tenant) gets their own independent SQLite database file and a
 * dedicated Sqlo connection, so data is fully isolated across users. New
 * databases are created and baseline-migrated automatically on first access.
 */
class MultiSqlo {
    #dir;
    #migrations;
    #options;
    #fileName;
    #maxOpen;
    /** Map iteration order is LRU order: oldest first, most-recent last. */
    #instances = new Map();
    /** File name → owning userId. Two users must never share one file. */
    #fileOwners = new Map();
    /**
     * @param opts Directory to store per-user databases, baseline migrations,
     *   connection options, and an optional file-name strategy.
     */
    constructor(opts) {
        this.#dir = resolve(opts.dir);
        this.#migrations = opts.migrations ?? [];
        this.#options = opts.options;
        this.#fileName = opts.fileName ?? ((userId) => `${userId}.db`);
        const maxOpen = opts.maxOpen ?? 100;
        if (maxOpen !== Infinity && (!Number.isInteger(maxOpen) || maxOpen < 1)) {
            throw new Error(`Invalid maxOpen: ${String(opts.maxOpen)}. Expected a positive integer or Infinity.`);
        }
        this.#maxOpen = maxOpen;
        mkdirSync(this.#dir, { recursive: true });
    }
    /**
     * Get the Sqlo instance for a user, creating and migrating their database
     * on first access. The instance is cached and reused across calls.
     *
     * @throws if `userId` is not a safe file name component.
     */
    for(userId) {
        if (!USER_ID_RE.test(userId)) {
            throw new Error(`Invalid userId: "${userId}". ` +
                'Must match /^[A-Za-z0-9][A-Za-z0-9._-]*$/ to be used as a file name.');
        }
        const cached = this.#instances.get(userId);
        if (cached) {
            // LRU touch: re-insert so this user becomes the most-recently used.
            this.#instances.delete(userId);
            this.#instances.set(userId, cached);
            return cached;
        }
        const fileName = this.#fileName(userId);
        if (typeof fileName !== 'string' ||
            fileName.length === 0 ||
            fileName.includes('/') ||
            fileName.includes('\\') ||
            // ':' blocks Windows drive-relative paths (e.g. "C:evil") that
            // path.join() would otherwise resolve outside the pool directory.
            fileName.includes(':') ||
            fileName.includes('\0') ||
            fileName === '..' ||
            fileName === '.') {
            throw new Error(`fileName() for "${userId}" must be a plain file name, got "${String(fileName)}".`);
        }
        const owner = this.#fileOwners.get(fileName);
        if (owner !== undefined && owner !== userId) {
            throw new Error(`fileName() maps both "${owner}" and "${userId}" to "${fileName}" — ` +
                'each tenant must have its own database file.');
        }
        const path = join(this.#dir, fileName);
        // Bound the number of open file descriptors / per-connection memory in
        // multi-tenant deployments with many distinct users. Evict the oldest
        // (least-recently used) connection before opening a new one. Done only
        // after `fileName` is validated, so a bad file name has no side effect.
        while (this.#instances.size >= this.#maxOpen) {
            const oldest = this.#instances.keys().next().value;
            if (oldest === undefined)
                break;
            const evicted = this.#instances.get(oldest);
            // Close before dropping the cache entry: a failed close (e.g. an open
            // transaction) must leave the pool consistent, not leak a connection.
            evicted?.close();
            this.#instances.delete(oldest);
            const evictedFile = this.#fileName(oldest);
            if (this.#fileOwners.get(evictedFile) === oldest) {
                this.#fileOwners.delete(evictedFile);
            }
        }
        // Force the per-user path and an open connection: spreading `options`
        // after `path` would let a caller-supplied `options.path` override it
        // and make every tenant share one database; `open: false` would make
        // the baseline migration fail on a closed connection.
        const db = new Sqlo({ ...(this.#options ?? {}), open: true, path });
        // Migrations are applied unconditionally and idempotently: the version
        // table records what is already applied, so this is a no-op for migrated
        // databases — and it heals a database file that a previous crash left
        // behind before its baseline migrations finished.
        if (this.#migrations.length > 0) {
            try {
                db.migrate(this.#migrations);
            }
            catch (err) {
                // Bootstrap failed — never leak the just-opened connection. It was
                // not registered in the cache, so closeAll() could not close it.
                db.close();
                throw err;
            }
        }
        this.#instances.set(userId, db);
        this.#fileOwners.set(fileName, userId);
        return db;
    }
    /**
     * Whether a user's instance is currently open (cached).
     */
    has(userId) {
        return this.#instances.has(userId);
    }
    /**
     * Close a single user's database connection.
     */
    close(userId) {
        const db = this.#instances.get(userId);
        if (db) {
            db.close();
            this.#instances.delete(userId);
            const fileName = this.#fileName(userId);
            if (this.#fileOwners.get(fileName) === userId) {
                this.#fileOwners.delete(fileName);
            }
        }
    }
    /**
     * Close every open user database.
     *
     * Every instance is attempted. An instance that cannot close (e.g. it
     * still has an open transaction) stays in the cache so the caller can
     * retry after fixing the cause — a failed close must not leak a
     * connection outside the pool.
     */
    closeAll() {
        let firstError;
        const failed = new Map();
        for (const [userId, db] of this.#instances) {
            try {
                db.close();
            }
            catch (err) {
                failed.set(userId, db);
                firstError ??= err;
            }
        }
        this.#instances.clear();
        this.#fileOwners.clear();
        for (const [userId, db] of failed) {
            this.#instances.set(userId, db);
            this.#fileOwners.set(this.#fileName(userId), userId);
        }
        if (firstError !== undefined)
            throw firstError;
    }
    /**
     * Number of currently open (cached) user instances.
     */
    get size() {
        return this.#instances.size;
    }
}

/**
 * Schema diff — compare two table definitions and produce migration guidance.
 *
 * Sqlo never applies schema changes automatically (#30: SQL-file migrations
 * only). This module is the "planning aid": it tells you exactly what SQL
 * would be needed to move from one table definition to another, split into
 * safe statements (which you can run via ALTER TABLE / CREATE INDEX) and
 * warnings (changes SQLite cannot apply in place — those require a
 * table-rebuild migration written by hand).
 */
/**
 * Remove balanced wrapping parentheses from an expression, so
 * `(datetime('now'))` and `datetime('now')` compare equal.
 */
function stripOuterParens(text) {
    let s = text.trim();
    for (;;) {
        if (!s.startsWith('(') || !s.endsWith(')'))
            return s;
        let depth = 0;
        let outerPairOnly = true;
        for (let i = 0; i < s.length; i++) {
            const ch = s[i];
            if (ch === '(')
                depth++;
            else if (ch === ')') {
                depth--;
                if (depth === 0 && i !== s.length - 1) {
                    outerPairOnly = false;
                    break;
                }
            }
        }
        if (!outerPairOnly || depth !== 0)
            return s;
        s = s.slice(1, -1).trim();
    }
}
/**
 * Stable comparison key for a DEFAULT value. Reflected defaults come back
 * as JS literals or parameterless fragments (expressions), while authored
 * defaults may be literals, booleans, or `sql\`...\`` fragments. Normalizing
 * both sides here keeps `schemaDiff(reflected, desired)` quiet when nothing
 * actually changed — the library's advertised introspection workflow.
 */
function normalizeDefault(value) {
    if (value === undefined || value === null)
        return null;
    if (typeof value === 'boolean')
        return value ? 1 : 0;
    if (typeof value === 'object') {
        const fragment = value;
        if (fragment[SQL_FRAGMENT] === true) {
            return { expr: stripOuterParens(fragment.text ?? '') };
        }
        // Any other object (Date, Map, ...) cannot be a SQLite literal — keep
        // its identity so an accidental value still shows up as a change.
        return { object: String(value) };
    }
    if (typeof value === 'string')
        return { literal: value };
    return value;
}
function columnKey(col) {
    // Serialize type + constraints so we can detect meaningful changes while
    // ignoring key ordering. Plain-string CHECK/where are compared by text.
    // `comment` is intentionally excluded: it is documentation-only metadata
    // with no effect on the database structure, so editing a comment must not
    // surface as a structural change requiring a table rebuild.
    const chk = col.check;
    const checkText = chk === undefined ? undefined : (typeof chk === 'string' ? chk : chk.text);
    return JSON.stringify({
        type: col.type.toUpperCase(),
        primaryKey: col.primaryKey ?? false,
        autoIncrement: col.autoIncrement ?? false,
        notNull: col.notNull ?? false,
        unique: col.unique ?? false,
        collate: col.collate ?? null,
        default: normalizeDefault(col.default),
        check: checkText ?? null,
        // Normalize key order: two callers may describe the same reference
        // with different object-literal property order.
        references: col.references
            ? {
                table: col.references.table,
                column: col.references.column,
                onDelete: col.references.onDelete ?? null,
                onUpdate: col.references.onUpdate ?? null,
            }
            : null,
    });
}
function fragmentText(x) {
    return typeof x === 'string' ? x : x.text;
}
function sameIndexes(a, b) {
    if (a.name !== b.name)
        return false;
    if ((a.unique ?? false) !== (b.unique ?? false))
        return false;
    const colsA = a.columns.map((c) => (typeof c === 'string' ? c : `${c.name} ${c.direction ?? 'ASC'}`));
    const colsB = b.columns.map((c) => (typeof c === 'string' ? c : `${c.name} ${c.direction ?? 'ASC'}`));
    if (JSON.stringify(colsA) !== JSON.stringify(colsB))
        return false;
    const wA = a.where ? fragmentText(a.where) : null;
    const wB = b.where ? fragmentText(b.where) : null;
    return wA === wB;
}
function hasIncompatibleAddColumn(name, col) {
    // SQLite's ALTER TABLE ADD COLUMN cannot add PRIMARY KEY / UNIQUE columns.
    if (col.primaryKey || col.unique) {
        return `Column "${name}" cannot be added with ALTER TABLE because it is PRIMARY KEY or UNIQUE. Requires a table-rebuild migration.`;
    }
    // SQLite requires a REFERENCES column added via ALTER TABLE to have a NULL default.
    if (col.references && col.default !== undefined && col.default !== null) {
        return `Column "${name}" has a FOREIGN KEY with a non-NULL DEFAULT — SQLite cannot add it with ALTER TABLE. Requires a table-rebuild migration.`;
    }
    if (col.notNull && col.default === undefined) {
        return `Column "${name}" is NOT NULL without a DEFAULT — SQLite cannot add it to a non-empty table. Add a DEFAULT or allow NULL.`;
    }
    return null;
}
/**
 * Compare two table definitions and produce migration guidance.
 */
function schemaDiff(from, to) {
    const result = {
        addedColumns: [],
        removedColumns: [],
        changedColumns: [],
        addedIndexes: [],
        removedIndexes: [],
        statements: [],
        warnings: [],
    };
    // ---- Columns ----
    const fromCols = Object.keys(from.columns);
    const toCols = Object.keys(to.columns);
    for (const name of toCols) {
        if (!from.columns[name]) {
            result.addedColumns.push(name);
            const col = to.columns[name];
            const warn = hasIncompatibleAddColumn(name, col);
            if (warn) {
                result.warnings.push(warn);
            }
            else {
                result.statements.push(`ALTER TABLE ${quoteIdent(to.name)} ADD COLUMN ${quoteIdent(name)} ${columnDDL(col)};`);
            }
        }
        else if (columnKey(from.columns[name]) !== columnKey(to.columns[name])) {
            result.changedColumns.push(name);
            result.warnings.push(`Column "${name}": type/constraints changed (SQLite cannot ALTER COLUMN in place). ` +
                `Requires a table-rebuild migration: create a new table, copy data, drop the old table, rename.`);
        }
    }
    for (const name of fromCols) {
        if (!to.columns[name]) {
            result.removedColumns.push(name);
            result.warnings.push(`Column "${name}" was removed. SQLite 3.35+ supports DROP COLUMN but it may fail on indexed/constrained columns — verify and write a rebuild migration if needed.`);
        }
    }
    // ---- Indexes ----
    // Index names are schema-wide. For an attached table (`aux.t`) the DROP
    // must target the same schema, otherwise it silently targets main.
    const indexSchemaPrefix = to.name.includes('.')
        ? `${to.name.slice(0, to.name.indexOf('.'))}.`
        : '';
    const dropIndexSql = (name) => `DROP INDEX IF EXISTS ${quoteIdent(indexSchemaPrefix + name)};`;
    // Index DDL strings do not carry a terminator (Model#sync executes them
    // one by one). A generated migration is a multi-statement script, so every
    // statement must end with `;` or `db.exec(statements.join('\n'))` fails
    // with "near CREATE: syntax error" as soon as two indexes are added.
    const indexStatements = (indexes) => indexDDLs({ ...to, indexes }).map((statement) => statement.endsWith(';') ? statement : `${statement};`);
    const fromIdx = new Map((from.indexes ?? []).map((i) => [i.name, i]));
    const toIdx = new Map((to.indexes ?? []).map((i) => [i.name, i]));
    for (const [name, idx] of toIdx) {
        if (!fromIdx.has(name)) {
            result.addedIndexes.push(name);
            result.statements.push(...indexStatements([idx]));
        }
        else if (!sameIndexes(fromIdx.get(name), idx)) {
            result.removedIndexes.push(name);
            result.addedIndexes.push(name);
            result.statements.push(dropIndexSql(name));
            result.statements.push(...indexStatements([idx]));
        }
    }
    for (const [name] of fromIdx) {
        if (!toIdx.has(name)) {
            result.removedIndexes.push(name);
            result.statements.push(dropIndexSql(name));
        }
    }
    // ---- Table-level options (strict / withoutRowId / table checks) ----
    if ((from.strict ?? false) !== (to.strict ?? false)) {
        result.warnings.push(`Table option "strict" changed (${from.strict ?? false} → ${to.strict ?? false}). ` +
            `Cannot be applied in place — requires a table-rebuild migration.`);
    }
    if ((from.withoutRowId ?? false) !== (to.withoutRowId ?? false)) {
        result.warnings.push(`Table option "withoutRowId" changed (${from.withoutRowId ?? false} → ${to.withoutRowId ?? false}). ` +
            `Cannot be applied in place — requires a table-rebuild migration.`);
    }
    // CHECK constraints are a set: reordering the array is not a schema
    // change and must not demand a table rebuild.
    const fromChecks = (from.checks ?? []).map((c) => fragmentText(c).trim()).sort();
    const toChecks = (to.checks ?? []).map((c) => fragmentText(c).trim()).sort();
    if (JSON.stringify(fromChecks) !== JSON.stringify(toChecks)) {
        result.warnings.push(`Table-level CHECK constraints changed. Cannot be applied in place — requires a table-rebuild migration.`);
    }
    return result;
}
/**
 * Generate a ready-to-save migration SQL file from a schema diff.
 * The caller is expected to review and save the result as a `.sql` migration
 * file, then run it through `db.migrate()`.
 */
function generateMigrationSql(from, to, header = '') {
    const diff = schemaDiff(from, to);
    const lines = [];
    if (header)
        lines.push(header);
    lines.push(`-- Migration: ${to.name} (generated by schemaDiff)`);
    lines.push('');
    if (diff.statements.length > 0) {
        lines.push('-- Safe statements');
        lines.push(...diff.statements);
        lines.push('');
    }
    if (diff.warnings.length > 0) {
        lines.push('-- ⚠️  Manual review required (SQLite cannot apply in place):');
        lines.push(...diff.warnings.map((w) => `--   ${w}`));
        lines.push('');
    }
    if (diff.addedColumns.length === 0 && diff.removedColumns.length === 0 &&
        diff.changedColumns.length === 0 && diff.addedIndexes.length === 0 &&
        diff.removedIndexes.length === 0 && diff.warnings.length === 0) {
        lines.push('-- No schema differences.');
    }
    return lines.join('\n');
}

/**
 * Schema introspection — read the *actual* table structure from the
 * database and turn it into a TableDef that can be diffed against the
 * schema in your code.
 *
 * Real-world workflow: your database file already exists (created by an
 * older version), your code holds the latest schema. Introspect the live
 * table, then `schemaDiff(actual, desired)` to see exactly which columns /
 * indexes are missing and generate a migration.
 */
/**
 * Read a table's actual structure from the database.
 *
 * Returns a `TableDef` whose columns/indexes mirror what SQLite currently
 * has, suitable for passing as the `from` argument to `schemaDiff()`.
 *
 * ```ts
 * const actual = reflectTableSchema(db, 'users');
 * const diff = schemaDiff(actual, desiredSchema);
 * ```
 *
 * Detected: columns (type / notNull / primaryKey / default), indexes
 * (unique / partial), table options (strict / withoutRowId).
 *
 * Not detected (SQLite does not expose them via PRAGMA): column-level
 * CHECK expressions, column references (foreign keys), COLLATE, and
 * column comments (`ColumnDef.comment` is documentation-only metadata and
 * is not stored in the database). These are best read from your schema
 * files / migrations instead.
 */
function reflectTableSchema(exec, table) {
    const result = reflectRaw(exec, table);
    // Reflected column types come from PRAGMA at runtime and cannot be
    // statically verified against `SqliteType` — cast to the public `TableDef`.
    return result;
}
/** Runtime implementation of `reflectTableSchema` with broad column typing. */
function reflectRaw(exec, table) {
    // Split "schema.table" (attached database) from a bare "table" name.
    const parts = table.split('.');
    const schema = parts.length === 2 ? parts[0] : 'main';
    const name = parts.length === 2 ? parts[1] : table;
    const schemaIdent = quoteIdent(schema);
    const tableIdent = quoteIdent(name);
    // sqlite_master lives in each attached schema.
    const master = `${schemaIdent}.sqlite_master`;
    // One lookup serves existence, AUTOINCREMENT detection, and table options:
    // the CREATE TABLE SQL is the only reliable source for all three.
    const sqlRow = exec.prepare(`SELECT sql FROM ${master} WHERE type = ? AND name = ?`).get('table', name);
    if (!sqlRow) {
        throw new Error(`Table "${table}" does not exist.`);
    }
    // ---- Columns ----
    const colRows = exec.prepare(`PRAGMA ${schemaIdent}.table_info(${tableIdent})`).all();
    const columns = {};
    for (const col of colRows) {
        const def = {
            type: col.type || 'TEXT', // SQLite reports '' for typeless columns
        };
        if (col.pk > 0)
            def.primaryKey = true;
        if (col.notnull === 1)
            def.notNull = true;
        if (col.dflt_value !== null)
            def.default = parseDefaultLiteral(col.dflt_value);
        columns[col.name] = def;
        columns[col.name] = def;
    }
    // Foreign keys are not in table_info, but foreign_key_list exposes them
    // (target table/column + ON DELETE / ON UPDATE actions). NO ACTION is the
    // default and is omitted so it compares equal to an absent option.
    const fkRows = exec
        .prepare(`PRAGMA ${schemaIdent}.foreign_key_list(${tableIdent})`)
        .all();
    for (const fk of fkRows) {
        const column = columns[fk.from];
        // ColumnDef carries a single reference; SQLite permits several on one
        // column, which no single TableDef can represent. Keep the first.
        if (column === undefined || column.references !== undefined || fk.to === null)
            continue;
        const onDelete = refAction(fk.on_delete);
        const onUpdate = refAction(fk.on_update);
        column.references = {
            table: fk.table,
            column: fk.to,
            ...(onDelete !== undefined ? { onDelete } : {}),
            ...(onUpdate !== undefined ? { onUpdate } : {}),
        };
    }
    // AUTOINCREMENT is not reported by PRAGMA table_info. Keyword detection
    // runs on a copy with string literals and quoted identifiers stripped, so
    // DEFAULT 'AUTOINCREMENT' or a column named "AUTOINCREMENT" cannot produce
    // a false positive.
    const strippedSql = sqlRow.sql ? stripQuoted(sqlRow.sql) : '';
    const hasAutoincrement = /\bAUTOINCREMENT\b/i.test(strippedSql);
    // ---- Indexes (exclude implicit indexes SQLite manages internally) ----
    const idxRows = exec.prepare(`PRAGMA ${schemaIdent}.index_list(${tableIdent})`).all();
    const indexes = [];
    for (const idx of idxRows) {
        if (idx.origin === 'u') {
            // UNIQUE constraint → single column becomes `unique: true` on the
            // column; a multi-column constraint is preserved as a unique index (it
            // used to be dropped entirely, so schemaDiff kept trying to re-add it).
            const info = exec.prepare(`PRAGMA ${schemaIdent}.index_info(${quoteIdent(idx.name)})`).all();
            const cols = info
                .sort((a, b) => a.seqno - b.seqno)
                .map((i) => i.name)
                .filter((n) => n !== null);
            if (cols.length === 1) {
                const col = columns[cols[0]];
                if (col)
                    col.unique = true;
            }
            else if (cols.length > 1) {
                indexes.push({ name: idx.name, columns: cols, unique: true });
            }
            continue;
        }
        // origin 'pk' (primary key) is already captured in column definitions.
        if (idx.origin !== 'c')
            continue;
        const info = exec.prepare(`PRAGMA ${schemaIdent}.index_info(${quoteIdent(idx.name)})`).all();
        const cols = info
            .sort((a, b) => a.seqno - b.seqno)
            .map((i) => i.name)
            .filter((n) => n !== null);
        indexes.push({
            name: idx.name,
            columns: cols,
            ...(idx.unique === 1 ? { unique: true } : {}),
        });
    }
    // Attach AUTOINCREMENT to the single INTEGER PRIMARY KEY column if detected.
    if (hasAutoincrement) {
        for (const col of Object.values(columns)) {
            if (col.primaryKey && /INTEGER/i.test(col.type)) {
                col.autoIncrement = true;
                break;
            }
        }
    }
    // ---- Table options from the CREATE TABLE SQL ----
    // Detection uses the same quote-stripped SQL as AUTOINCREMENT: text like
    // CHECK (x <> 'STRICT') cannot produce a false positive.
    const strict = /\bSTRICT\b/i.test(strippedSql);
    const withoutRowId = /\bWITHOUT\s+ROWID\b/i.test(strippedSql);
    return {
        name: table,
        columns,
        ...(indexes.length > 0 ? { indexes } : {}),
        ...(strict ? { strict } : {}),
        ...(withoutRowId ? { withoutRowId } : {}),
    };
}
/** NO ACTION is SQLite's default and is not part of a TableDef. */
function refAction(value) {
    return value === '' || value.toUpperCase() === 'NO ACTION' ? undefined : value;
}
/**
 * Replace quoted string literals and identifiers with empty placeholders, so
 * keyword scans only see real SQL keywords.
 */
function stripQuoted(sql) {
    // Quoted text first, then comments: a comment such as `/* STRICT */` or
    // `-- AUTOINCREMENT` must not drive table-option detection.
    return sql
        .replace(/'(?:[^']|'')*'/g, "''")
        .replace(/"(?:[^"]|"")*"/g, '""')
        .replace(/`(?:[^`]|``)*`/g, '``')
        .replace(/\[(?:[^\]]|\]\])*\]/g, '[]')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/--[^\n]*/g, ' ');
}
/**
 * Best-effort conversion of a SQLite default-value literal into a JS value.
 * SQLite reports defaults as strings (e.g. "0", "'draft'", "CURRENT_TIMESTAMP").
 * Numeric literals become numbers, quoted strings become strings, NULL becomes
 * null, and anything else is returned as a parameterless SqlFragment so the
 * reflected schema round-trips through `tableDDL()` / `schemaDiff()` exactly
 * like the original `sql\`...\`` default.
 */
function parseDefaultLiteral(text) {
    const s = text.trim();
    if (/^null$/i.test(s))
        return null;
    if (/^true$/i.test(s))
        return 1;
    if (/^false$/i.test(s))
        return 0;
    // Number (incl. scientific notation and bare-fraction forms like .5)
    if (/^[+-]?(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?$/.test(s)) {
        return Number(s);
    }
    // Quoted string '...' (SQLite doubles single quotes inside)
    if (s.startsWith("'") && s.endsWith("'")) {
        return s.slice(1, -1).replace(/''/g, "'");
    }
    // Everything else (expressions, CURRENT_TIMESTAMP, function calls...)
    return raw(s);
}

/**
 * Load table definitions from JSON.
 *
 * Table schemas are plain data, so they can live in `.json` files and be
 * loaded at runtime — useful for configuration-driven or multi-tenancy
 * setups. The loaded definition goes through the same `db.define()` schema
 * validation as object literals.
 *
 * Note: CHECK/WHERE constraints must be plain SQL strings in JSON (a JSON
 * file cannot express a bound-parameter fragment). This matches the
 * `SqlFragment | string` acceptance in `TableDef`.
 */
/**
 * Synchronously load a table definition from a JSON file.
 *
 * ```json
 * {
 *   "name": "users",
 *   "columns": {
 *     "id":   { "type": "INTEGER", "primaryKey": true, "autoIncrement": true },
 *     "name": { "type": "TEXT", "notNull": true },
 *     "age":  { "type": "INTEGER", "check": "age >= 0" }
 *   },
 *   "indexes": [
 *     { "name": "idx_users_name", "columns": ["name"] }
 *   ]
 * }
 * ```
 */
function loadTableDefSync(jsonPath) {
    const absPath = resolve(jsonPath);
    const text = readFileSync(absPath, 'utf-8');
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch (err) {
        throw new Error(`Failed to parse table definition JSON "${jsonPath}": ${err.message}`);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error(`Table definition JSON "${jsonPath}" must contain a single object, got ${Array.isArray(parsed) ? 'an array' : typeof parsed}.`);
    }
    const def = parsed;
    const { errors } = validateSchema(def);
    if (errors.length > 0) {
        throw new Error(`Invalid table definition "${jsonPath}":\n  ${errors.join('\n  ')}`);
    }
    return def;
}

/**
 * Async ORM layer — AsyncModel and AsyncQueryBuilder.
 *
 * The "brain on the main thread, hands in the worker" split: the main thread
 * owns all types and query construction (pure functions, zero blocking); the
 * worker is a remote connection that only executes final SQL. These classes
 * mirror the synchronous `Model` and `QueryBuilder` APIs, but every terminal
 * call is a single RPC to the worker.
 *
 * Query construction is deliberately shared with the sync layer:
 * `AsyncQueryBuilder` wraps a real `QueryBuilder` used purely for SQL
 * compilation (`toSql`, `buildWhere`, `buildFirstSql`, …), never for
 * execution; insert/update pipelines reuse the same pure helpers as `Model`.
 * There is exactly one place that knows how a query is built.
 */
// ---------------------------------------------------------------------------
// AsyncQueryBuilder
// ---------------------------------------------------------------------------
/**
 * An executor that is never used for actual execution. AsyncQueryBuilder only
 * compiles SQL through the wrapped QueryBuilder; final execution always goes
 * through `#exec` (a single RPC). Defensive: if a non-terminal wrapper ever
 * leaked into a sync terminal method, this throws loudly instead of silently
 * running on the main thread.
 */
const UNREACHABLE_EXECUTOR = {
    prepare() {
        throw new Error('AsyncQueryBuilder compiles SQL on the main thread but never executes ' +
            'synchronously — use the async terminal methods (all/first/count/pluck).');
    },
};
/**
 * Fluent async SELECT query builder.
 *
 * Chain the same methods as the sync `QueryBuilder`; only the terminal calls
 * (`all`, `first`, `count`, `pluck`) are async — each runs as a single RPC to
 * the worker. Non-terminal chaining is synchronous and free (SQL stays on the
 * main thread).
 */
class AsyncQueryBuilder {
    #qb;
    #exec;
    /**
     * @param exec AsyncExecutor that executes compiled SQL (an AsyncSqlo).
     * @param table Table name to query (`"table"` or `"schema.table"`).
     */
    constructor(exec, table) {
        this.#exec = exec;
        this.#qb = new QueryBuilder(UNREACHABLE_EXECUTOR, table);
    }
    // ---- SELECT ----
    /** Restrict the SELECT to columns (quoted) or SQL fragments (aliases, aggregates). */
    select(...cols) {
        this.#qb.select(...cols);
        return this;
    }
    /** Emit `SELECT DISTINCT` to de-duplicate result rows. */
    distinct() {
        this.#qb.distinct();
        return this;
    }
    // ---- JOIN ----
    /** INNER JOIN `table` on a `sql\`...\`` ON clause. */
    join(table, on) {
        this.#qb.join(table, on);
        return this;
    }
    /** LEFT JOIN `table` on a `sql\`...\`` ON clause. */
    leftJoin(table, on) {
        this.#qb.leftJoin(table, on);
        return this;
    }
    /** RIGHT JOIN `table` on a `sql\`...\`` ON clause. */
    rightJoin(table, on) {
        this.#qb.rightJoin(table, on);
        return this;
    }
    /** FULL OUTER JOIN `table` on a `sql\`...\`` ON clause. */
    fullJoin(table, on) {
        this.#qb.fullJoin(table, on);
        return this;
    }
    // ---- WHERE ----
    /** Add an AND condition — plain-object expression or `sql\`...\`` fragment. */
    where(cond) {
        this.#qb.where(cond);
        return this;
    }
    /** Add an OR condition — same accepted shapes as `where()`. */
    orWhere(cond) {
        this.#qb.orWhere(cond);
        return this;
    }
    /** Append a raw SQL fragment as an AND condition (no param binding). */
    raw(fragment) {
        this.#qb.raw(fragment);
        return this;
    }
    // ---- GROUP / HAVING / ORDER ----
    /** GROUP BY columns (quoted) or SQL fragments (expressions). */
    groupBy(...cols) {
        this.#qb.groupBy(...cols);
        return this;
    }
    /** HAVING condition on aggregated groups — same shapes as `where()`. */
    having(cond) {
        this.#qb.having(cond);
        return this;
    }
    /** ORDER BY a column (quoted) or a `sql\`...\`` fragment, with direction. */
    orderBy(col, dir = 'ASC') {
        this.#qb.orderBy(col, dir);
        return this;
    }
    /** LIMIT the number of returned rows (bound as a parameter). */
    limit(n) {
        this.#qb.limit(n);
        return this;
    }
    /** OFFSET the result window (bound as a parameter; usually paired with `limit()`). */
    offset(n) {
        this.#qb.offset(n);
        return this;
    }
    // ---- Build SQL (pure, synchronous) ----
    /** Build only the WHERE clause (with params) — used for UPDATE/DELETE composition. */
    buildWhere() {
        return this.#qb.buildWhere();
    }
    /** Return the compiled SQL string and bound parameters. */
    toSql() {
        return this.#qb.toSql();
    }
    /** Compile the `first()` query (LIMIT 1 copy of the builder). Pure. */
    buildFirstSql() {
        return this.#qb.buildFirstSql();
    }
    /** Compile the `count()` query (COUNT(*) over the builder). Pure. */
    buildCountSql() {
        return this.#qb.buildCountSql();
    }
    /** Compile the `pluck(col)` query (projection copy of the builder). Pure. */
    buildPluckSql(col) {
        return this.#qb.buildPluckSql(col);
    }
    // ---- Execute (one RPC each) ----
    /** Execute and return all matching rows. */
    async all() {
        const { sql, params } = this.toSql();
        return this.#exec.all(sql, ...params);
    }
    /** Execute and return the first row, or undefined if none. */
    async first() {
        const { sql, params } = this.buildFirstSql();
        return this.#exec.get(sql, ...params);
    }
    /** Execute the COUNT query. */
    async count() {
        const { sql, params } = this.buildCountSql();
        const row = await this.#exec.get(sql, ...params);
        // Coerce: with readBigInts the driver returns a bigint — COUNT fits a
        // safe integer in realistic use, surface a plain number.
        return row?.c === undefined ? 0 : Number(row.c);
    }
    /** Execute and return values of a single column. */
    async pluck(col) {
        const { sql, params } = this.buildPluckSql(col);
        const rows = await this.#exec.all(sql, ...params);
        return rows.map((r) => r[col]);
    }
}
// ---------------------------------------------------------------------------
// AsyncModel
// ---------------------------------------------------------------------------
/**
 * Async typed CRUD operations bound to a single table schema — the async
 * mirror of `Model`, created via `AsyncSqlo#define(schema)`.
 *
 * Insert/read/update/delete methods are type-driven by the schema's row,
 * insert, and patch types and share their SQL construction with the sync
 * layer. Tables are created explicitly with `sync()` — never automatically.
 * Every method returns a Promise; each call crosses the worker boundary once.
 */
class AsyncModel {
    #schema;
    #exec;
    #columnNames;
    #pkCols;
    table;
    /**
     * @param exec AsyncExecutor that executes prepared statements (an AsyncSqlo).
     * @param schema The table definition that drives this model's types.
     */
    constructor(exec, schema) {
        this.#exec = exec;
        this.#schema = schema;
        this.table = schema.name;
        this.#columnNames = new Set(Object.keys(schema.columns));
        this.#pkCols = pkColumns(schema);
    }
    // ---- Schema sync ----
    /**
     * Create the table (and indexes) if they do not exist.
     * Must be called explicitly — the ORM will not auto-create tables.
     */
    async sync() {
        await this.#exec.exec(tableDDL(this.#schema));
        for (const ddl of indexDDLs(this.#schema)) {
            await this.#exec.exec(ddl);
        }
    }
    // ---- INSERT ----
    /**
     * Insert a row and return the full row.
     */
    async insert(data) {
        validateKeys(this.#schema, this.table, data, this.#columnNames);
        const { sql, values } = buildInsertSql(this.#schema, this.table, data);
        const result = await this.#exec.run(sql, ...values);
        // `run().lastInsertRowid` is correct even for INSERT ... DEFAULT VALUES,
        // and — unlike a separate `SELECT last_insert_rowid()` RPC — it is bound to
        // this statement, so concurrent inserts cannot resolve each other's row.
        const { sql: selSql, params } = resolveAfterInsertSql(this.#schema, this.table, data, result.lastInsertRowid);
        return (await this.#exec.get(selSql, ...params));
    }
    /**
     * Insert multiple rows atomically — either all succeed or none are kept.
     *
     * Wrapped in a transaction when the executor supports it (AsyncSqlo does).
     * When called inside an outer `db.transaction(...)`, this nests via
     * SAVEPOINT and participates in the outer commit/rollback.
     *
     * For very large batches, pass `{ chunkSize }` to insert in chunks — each
     * chunk gets its own transaction (when not already inside an outer
     * transaction), keeping write-lock hold time and memory bounded. Errors
     * within a chunk roll back only that chunk; previously committed chunks
     * stay.
     */
    async insertMany(rows, options) {
        if (rows.length === 0)
            return [];
        const chunkSize = options?.chunkSize ?? rows.length;
        if (!Number.isInteger(chunkSize) || chunkSize < 1) {
            throw new Error(`insertMany: chunkSize must be a positive integer, got ${options?.chunkSize}.`);
        }
        const tx = this.#exec.transaction;
        const results = [];
        // Inside a transaction, insert through a model bound to the handle — the
        // `db`-bound execution path is serialized behind the active transaction
        // and would deadlock if used here.
        const insertAll = async (exec, list) => {
            const m = new AsyncModel(exec, this.#schema);
            const out = [];
            for (const r of list)
                out.push(await m.insert(r));
            return out;
        };
        if (chunkSize >= rows.length) {
            // Single batch — keep the existing atomic behaviour.
            if (tx) {
                return (await this.#exec.transaction(async (t) => insertAll(t, rows)));
            }
            return insertAll(this.#exec, rows);
        }
        for (let i = 0; i < rows.length; i += chunkSize) {
            const chunk = rows.slice(i, i + chunkSize);
            if (tx) {
                const inserted = (await this.#exec.transaction(async (t) => insertAll(t, chunk)));
                results.push(...inserted);
            }
            else {
                results.push(...(await insertAll(this.#exec, chunk)));
            }
        }
        return results;
    }
    // ---- SELECT ----
    /**
     * Find a row by its primary key (first primaryKey column).
     * Accepts number / bigint for INTEGER keys and string for TEXT/UUID keys.
     */
    async findById(id) {
        const pkCols = this.#pkCols;
        if (pkCols.length === 0) {
            throw new Error(`Table "${this.table}" has no primary key column defined. Use findOne() instead.`);
        }
        if (pkCols.length > 1) {
            throw new Error(`Table "${this.table}" has a composite primary key (${pkCols.join(', ')}). ` +
                'Use findOne({ ... }) with all key columns instead.');
        }
        const where = {};
        where[pkCols[0]] = id;
        return this.findOne(where);
    }
    /** Find a single row matching the condition. */
    async findOne(where) {
        const qb = this.query();
        qb.where(where);
        return qb.first();
    }
    /** Find all rows matching the optional condition. */
    async findAll(where) {
        const qb = this.query();
        if (where !== undefined)
            qb.where(where);
        return qb.all();
    }
    /** Convenience: alias for findAll(). */
    async all() {
        return this.findAll();
    }
    // ---- UPDATE ----
    /**
     * Update rows matching the condition. Returns the number of affected rows.
     * The `where` argument is required.
     */
    async update(patch, where) {
        validateKeys(this.#schema, this.table, patch, this.#columnNames);
        // Explicit `undefined` means "not patched" (matching the PatchOf type) —
        // never bind it, node:sqlite would reject it with an opaque TypeError.
        const patchEntries = Object.entries(patch).filter(([, v]) => v !== undefined);
        const patchKeys = patchEntries.map(([k]) => k);
        if (patchKeys.length === 0)
            return 0;
        const setClause = patchKeys.map((k) => `${quoteIdent(k)} = ?`).join(', ');
        const patchValues = patchEntries.map(([, v]) => v);
        const qb = new QueryBuilder(UNREACHABLE_EXECUTOR, this.table);
        qb.where(where);
        const { clause, params } = qb.buildWhere();
        if (!clause) {
            throw new Error('update() requires a WHERE condition. Use db.exec() for bulk updates.');
        }
        const result = await this.#exec.run(`UPDATE ${quoteIdent(this.table)} SET ${setClause} ${clause}`, ...patchValues, ...params);
        return Number(result.changes);
    }
    // ---- DELETE ----
    /**
     * Delete rows matching the condition. Returns the number of deleted rows.
     * The `where` argument is required.
     */
    async delete(where) {
        const qb = new QueryBuilder(UNREACHABLE_EXECUTOR, this.table);
        qb.where(where);
        const { clause, params } = qb.buildWhere();
        if (!clause) {
            throw new Error('delete() requires a WHERE condition. Use db.exec() for bulk deletes.');
        }
        const result = await this.#exec.run(`DELETE FROM ${quoteIdent(this.table)}${clause}`, ...params);
        return Number(result.changes);
    }
    /**
     * Delete all rows in the table. Returns the number of deleted rows.
     * Explicit escape hatch — unlike `delete()`, no WHERE is required.
     */
    async deleteAll() {
        const result = await this.#exec.run(`DELETE FROM ${quoteIdent(this.table)}`);
        return Number(result.changes);
    }
    // ---- COUNT / EXISTS ----
    /** Count rows matching the optional condition. */
    async count(where) {
        const qb = this.query();
        if (where !== undefined)
            qb.where(where);
        return qb.count();
    }
    /** Check if at least one row matches the condition (LIMIT 1 query). */
    async exists(where) {
        return (await this.query().select(raw('1')).where(where).first()) !== undefined;
    }
    // ---- Query builder ----
    /** Get a fluent AsyncQueryBuilder for this table. */
    query() {
        return new AsyncQueryBuilder(this.#exec, this.table);
    }
    /**
     * Return a copy of this model bound to a different executor (e.g. an
     * `AsyncTransaction` handle), keeping the exact same type. Use it inside a
     * transaction callback via `tx.model(...)`.
     */
    withExecutor(exec) {
        return new AsyncModel(exec, this.#schema);
    }
}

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
const __filename$1 = fileURLToPath(import.meta.url);
const __dirname$1 = dirname(__filename$1);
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
class AsyncSqlo {
    #worker;
    #pending = new Map();
    /** Index declarations must be checked before any DDL reaches the worker. */
    #indexOwners = new Map();
    #models = [];
    #nextId = 1;
    /** Used for migration diagnostics; scope identity is independent of the worker's stack depth. */
    #txDepth = 0;
    #txContext = new AsyncLocalStorage();
    /** Every close caller must wait for the same queued shutdown, including failures. */
    #closePromise;
    /**
     * Worker liveness. Once the worker has errored or exited, every future
     * `#send` fails fast instead of posting a message that would never be
     * answered (which would leave callers awaiting forever).
     */
    #dead = false;
    #deadError;
    /**
     * Tail of the FIFO dispatch lane. Outside transactions, every operation
     * (exec/all/get/run, backup, close) and every transaction is enqueued onto
     * this chain, so concurrent transactions cannot merge into one physical
     * transaction. While a transaction is open, ordinary operations bypass the
     * lane and join the open transaction instead (see {@link #dispatch}) —
     * connection semantics, mirroring the sync `Sqlo`.
     */
    #tail = Promise.resolve();
    #fkEnabled;
    #baseColumns;
    #onLog;
    #logLevel;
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
    constructor(path, options) {
        assertSqliteRuntime();
        // Align the foreign-key default with the sync Sqlo (#60): enforcement is
        // ON by default. Pass the resolved flag to the worker's DatabaseSync and
        // remember it here for the define() warning.
        if (options?.journalMode !== undefined && !isSqliteJournalMode(options.journalMode)) {
            throw new Error(`Invalid journalMode: "${String(options.journalMode)}". ` +
                'Expected one of: DELETE, TRUNCATE, PERSIST, MEMORY, WAL, OFF.');
        }
        const busyTimeout = options?.busyTimeout ?? 5000;
        if (!Number.isInteger(busyTimeout) || busyTimeout < 0) {
            throw new Error(`Invalid busyTimeout: ${String(options?.busyTimeout)}. Expected an integer >= 0.`);
        }
        const statementCache = options?.statementCache ?? 128;
        if (!Number.isInteger(statementCache) || statementCache < 0) {
            throw new Error(`Invalid statementCache: ${String(options?.statementCache)}. Expected an integer >= 0.`);
        }
        const fkEnabled = options?.enableForeignKeyConstraints !== false;
        this.#fkEnabled = fkEnabled;
        this.#baseColumns = options?.baseColumns ?? {};
        this.#onLog = options?.onLog;
        this.#logLevel = options?.logLevel ?? 'warn';
        // baseColumns and the log callback are main-thread concerns — strip them
        // (a function cannot be structured-cloned to the worker).
        const { baseColumns: _baseColumns, onLog: _onLog, logLevel: _logLevel, ...forwarded } = options ?? {};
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
        const workerPath = resolve(__dirname$1, 'async-worker.js');
        this.#worker = new Worker(workerPath, {
            workerData: { path, options: workerOptions },
        });
        this.#worker.on('message', (msg) => {
            if ('type' in msg && msg.type === 'log') {
                this.#emitLog(msg.entry);
                return;
            }
            const response = msg;
            const pending = this.#pending.get(response.id);
            if (!pending)
                return;
            this.#pending.delete(response.id);
            if (response.ok) {
                pending.resolve(response.data);
            }
            else {
                // Rebuild the SQLite error carrying errcode/errstr so the main thread
                // can classify it with isBusyError / isConstraintError — postMessage
                // would otherwise strip the extended result codes.
                const err = new Error(response.error?.message ?? 'Unknown worker error');
                err.name = response.error?.name ?? 'Error';
                if (response.error?.stack)
                    err.stack = response.error.stack;
                if (typeof response.error?.errcode === 'number')
                    err.errcode = response.error.errcode;
                if (typeof response.error?.errstr === 'string')
                    err.errstr = response.error.errstr;
                pending.reject(err);
            }
        });
        this.#worker.on('error', (err) => {
            // Mark dead first so queued operations also fail fast, then reject all
            // in-flight requests.
            this.#markDead(err);
            for (const [, p] of this.#pending) {
                p.reject(err);
            }
            this.#pending.clear();
        });
        this.#worker.on('exit', (code) => {
            this.#markDead(code !== 0
                ? new Error(`AsyncSqlo worker exited unexpectedly (code ${code}). Create a new AsyncSqlo instance.`)
                : new Error('AsyncSqlo worker has exited. Create a new AsyncSqlo instance to continue.'));
            // Even a clean exit cannot answer messages still pending at this point.
            for (const [, p] of this.#pending) {
                p.reject(this.#deadError);
            }
            this.#pending.clear();
        });
    }
    #markDead(err) {
        if (!this.#dead) {
            this.#dead = true;
            this.#deadError = err;
        }
    }
    /** A user handler must never break the connection. */
    #emitLog(entry) {
        const onLog = this.#onLog;
        if (onLog === undefined)
            return;
        try {
            onLog(entry);
        }
        catch {
            // deliberate: logging is observational
        }
    }
    /** Main-thread events (define / migrate) — worker events arrive via RPC. */
    #logLocal(event, message, fields) {
        if (this.#onLog === undefined)
            return;
        const level = fields?.level ?? 'info';
        if (!shouldLog(level, this.#logLevel))
            return;
        this.#emitLog({
            level,
            event,
            message,
            timestamp: Date.now(),
            ...(fields?.detail !== undefined ? { detail: fields.detail } : {}),
        });
    }
    // ---- Dispatch lane ----
    #enqueue(task) {
        if (this.#closePromise)
            return Promise.reject(new Error('AsyncSqlo connection is closing or closed.'));
        const run = this.#tail.then(task);
        // Keep the chain alive even when a task rejects.
        this.#tail = run.then(() => undefined, () => undefined);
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
    #dispatch(op, sql, params = []) {
        // Only operations issued from within the *current* transaction callback's
        // async context join the open transaction. Anything else — e.g. another
        // concurrent request sharing this connection — is queued on the FIFO
        // lane, so it can never be silently rolled back or committed with
        // someone else's work. Retained async continuations keep their expired scope.
        const scope = this.#txContext.getStore();
        if (scope)
            return this.#dispatchInScope(scope, op, sql, params);
        return this.#enqueue(() => this.#send(op, sql, params));
    }
    #assertScope(scope) {
        if (!scope.active) {
            throw new Error('AsyncSqlo transaction scope has ended. Use a new transaction or a database-bound model.');
        }
        if (scope.child) {
            throw new Error('AsyncSqlo nested scope is active. Use its handle inside the callback and await it before continuing in the outer scope.');
        }
    }
    async #dispatchInScope(scope, op, sql, params = []) {
        this.#assertScope(scope);
        return this.#send(op, sql, params);
    }
    /** SQLite has one LIFO savepoint stack, so sibling scopes cannot overlap. */
    async #withChild(scope, run) {
        this.#assertScope(scope);
        const result = run().finally(() => { delete scope.child; });
        // The outer scope must not commit or roll back until this child unwinds.
        // Keep a non-rejecting lifetime promise separate from the child's result.
        scope.child = result.then(() => undefined, () => undefined);
        return result;
    }
    #send(op, sql, params = []) {
        if (this.#dead) {
            return Promise.reject(this.#deadError ?? new Error('AsyncSqlo worker is no longer running.'));
        }
        return new Promise((resolve, reject) => {
            const id = this.#nextId++;
            this.#pending.set(id, { resolve: resolve, reject });
            try {
                this.#worker.postMessage({ id, op, sql, params });
            }
            catch (err) {
                // Unclonable parameters (e.g. a function) throw synchronously; without
                // this cleanup the pending entry would leak forever.
                this.#pending.delete(id);
                reject(err);
            }
        });
    }
    /**
     * Execute a SQL string (no return value).
     */
    exec(sql) {
        return this.#dispatch('exec', sql);
    }
    /**
     * Execute and return all rows.
     */
    all(sql, ...params) {
        return this.#dispatch('all', sql, params);
    }
    /**
     * Execute and return the first row, or undefined.
     */
    get(sql, ...params) {
        return this.#dispatch('get', sql, params);
    }
    /**
     * Execute and return { changes, lastInsertRowid }.
     *
     * `changes` / `lastInsertRowid` may be `bigint` when the worker returns
     * large integers — coerce with `Number()` if you need a plain number.
     */
    run(sql, ...params) {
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
    define(schema) {
        // Merge the connection-wide base columns into this schema (schema's own
        // columns win on name collisions) before validation and DDL generation.
        const merged = this.#withBaseColumns(schema);
        // Validate the schema
        const { errors, warnings } = validateSchema(merged);
        if (errors.length > 0) {
            throw new Error(`Invalid schema for table "${merged.name}":\n  ${errors.join('\n  ')}`);
        }
        for (const warning of warnings) {
            process.emitWarning(warning, { code: 'SQLO_SCHEMA_WARNING' });
        }
        // Foreign keys: warn when the schema declares references but the
        // connection has foreign-key enforcement disabled — the declared
        // ON DELETE / ON UPDATE actions would silently not fire.
        if (!this.#fkEnabled && schemaHasReferences(merged)) {
            process.emitWarning(`Table "${merged.name}" declares foreign key references but the connection has ` +
                'foreign key enforcement disabled (enableForeignKeyConstraints: false). ' +
                'ON DELETE / ON UPDATE actions will NOT fire. Enable the option to enforce them.', { code: 'SQLO_FOREIGN_KEYS_DISABLED' });
        }
        registerIndexes(merged, this.#indexOwners);
        const model = new AsyncModel(this, merged);
        this.#models.push(model);
        this.#logLocal('schema', `define model for "${merged.name}"`, {
            detail: `${Object.keys(merged.columns).length} columns, ${merged.indexes?.length ?? 0} indexes`,
        });
        return model;
    }
    /**
     * Create all defined tables and indexes.
     */
    async syncAll() {
        for (const model of this.#models) {
            await model.sync();
        }
    }
    #withBaseColumns(schema) {
        const base = this.#baseColumns;
        if (Object.keys(base).length === 0)
            return schema;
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
    async transaction(fn, options) {
        // A call from *inside* this transaction's async context is a genuine
        // nested transaction: run it directly (the worker turns it into a
        // SAVEPOINT). Enqueueing would deadlock — the lane is held by the outer
        // transaction, which is awaiting this very call.
        const scope = this.#txContext.getStore();
        if (scope)
            return this.#withChild(scope, () => this.#transactionOnce(fn));
        // Any other flow — including a concurrent request that happens to share
        // this connection while a transaction is open — must wait for the lane.
        // Previously it joined the open transaction as a savepoint, so its writes
        // were committed or rolled back with somebody else's work.
        const maxRetries = options?.retry ?? 0;
        let attempt = 0;
        for (;;) {
            try {
                return await this.#enqueue(() => this.#transactionOnce(fn));
            }
            catch (err) {
                if (!isBusyError(err) || attempt >= maxRetries)
                    throw err;
                attempt++;
                // Exponential backoff: 50ms, 100ms, 200ms, ... as a real sleep.
                // While sleeping, the dispatch lane is free for other requests.
                const delay = 50 * 2 ** (attempt - 1);
                await new Promise((r) => setTimeout(r, delay));
            }
        }
    }
    async #transactionOnce(fn, immediate = false) {
        await this.#send(immediate ? 'txBeginImmediate' : 'txBegin', '');
        this.#txDepth++;
        const scope = { active: true };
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
        }
        catch (err) {
            scope.active = false;
            if (scope.child)
                await scope.child;
            // If txCommit itself failed, the worker already unwound the transaction;
            // sending a rollback would only desync its depth.
            if (!commitStarted) {
                try {
                    await this.#send('txRollback', '');
                }
                catch {
                    // A failed rollback must not mask the original error.
                }
            }
            throw err;
        }
        finally {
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
    #makeTransaction(scope) {
        const owner = this;
        const tx = {
            exec: (sql) => owner.#dispatchInScope(scope, 'exec', sql),
            all: (sql, ...params) => owner.#dispatchInScope(scope, 'all', sql, params),
            get: (sql, ...params) => owner.#dispatchInScope(scope, 'get', sql, params),
            run: (sql, ...params) => owner.#dispatchInScope(scope, 'run', sql, params),
            transaction: (fn) => owner.#withChild(scope, () => owner.#transactionOnce(fn)),
            model: (m) => {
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
    async migrate(migrations, options) {
        const schema = options?.schema ?? 'main';
        // A duplicate name would be recorded once and silently skip afterwards.
        const seen = new Set();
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
        this.#logLocal('migrate', applied.length > 0 ? `applied ${applied.length} migration(s)` : 'no pending migrations', { detail: `schema "${schema}"` });
        return applied;
    }
    async #migrate(migrations, schema) {
        await this.#send('exec', ensureMigrationTableSql(schema));
        const tableColumns = await this.#send('all', migrationTableInfoSql(schema));
        if (!tableColumns.some((column) => column.name === 'checksum')) {
            try {
                await this.#send('exec', ensureMigrationChecksumColumnSql(schema));
            }
            catch (err) {
                // A concurrent migrator may have added it in the meantime.
                if (!/duplicate column name/i.test(err.message))
                    throw err;
            }
        }
        const rows = await this.#send('all', getAppliedMigrationsSql(schema));
        const applied = new Map();
        for (const row of rows)
            applied.set(row.name, row.applied_at);
        const checksumRows = await this.#send('all', getAppliedChecksumsSql(schema));
        const storedChecksums = new Map();
        for (const row of checksumRows)
            storedChecksums.set(row.name, row.checksum);
        for (const m of migrations) {
            if (!applied.has(m.name))
                continue;
            const current = migrationChecksum(m);
            const stored = storedChecksums.get(m.name);
            if (stored === null || stored === undefined) {
                await this.#send('run', backfillChecksumSql(schema), [current, m.name]);
            }
            else if (stored !== current) {
                throw new Error(`Migration "${m.name}" changed after it was applied (checksum mismatch). ` +
                    'Applied migrations must stay immutable.');
            }
        }
        const pending = computePending(migrations, applied);
        const freshlyApplied = [];
        for (const m of pending) {
            let alreadyApplied = false;
            try {
                // BEGIN IMMEDIATE serializes concurrent migrators on the write lock;
                // re-checking inside the transaction closes the race window.
                await this.#transactionOnce(async (tx) => {
                    const inside = await tx.all(getAppliedMigrationsSql(schema));
                    if (inside.some((r) => r.name === m.name)) {
                        alreadyApplied = true;
                        return;
                    }
                    await this.#applyMigration(tx, m, schema);
                }, true);
            }
            catch (err) {
                const scope = this.#txDepth === 0 ? 'DB has been rolled back' : 'rolled back to savepoint';
                throw new Error(`Migration "${m.name}" failed. ${scope}.`, { cause: err });
            }
            if (!alreadyApplied)
                freshlyApplied.push(m);
        }
        return freshlyApplied;
    }
    async #applyMigration(tx, m, schema) {
        const ts = new Date().toISOString();
        if (typeof m.up === 'string') {
            await tx.exec(m.up);
        }
        else {
            await m.up({ exec: async (sql) => { await tx.exec(sql); } });
        }
        await tx.run(insertMigrationRecordSql(schema), m.name, ts, migrationChecksum(m));
    }
    /**
     * List all migrations with their applied status — the async mirror of
     * `Sqlo#migrationStatus`. Pass `{ schema }` to inspect an attached
     * database's migration history.
     */
    async migrationStatus(migrations, options) {
        const schema = options?.schema ?? 'main';
        // Read-only: never create the version table as a side effect.
        const exists = await this.get(migrationTableExistsSql(schema));
        const applied = new Map();
        if (exists !== undefined) {
            const rows = await this.all(getAppliedMigrationsSql(schema));
            for (const row of rows)
                applied.set(row.name, row.applied_at);
        }
        return migrations.map((m) => ({
            name: m.name,
            appliedAt: applied.get(m.name) ?? null,
        }));
    }
    // ---- Connection introspection ----
    /** Whether this wrapper can still serve operations. */
    get isOpen() {
        return !this.#closePromise && !this.#dead;
    }
    /** The SQLite library version running inside the worker. */
    async version() {
        const row = await this.get('SELECT sqlite_version() AS v');
        return row.v;
    }
    /**
     * Check whether a table exists (optionally `schema.table`). The async
     * mirror of `Sqlo#tableExists`.
     */
    async tableExists(name) {
        let schema;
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
    async attach(path, name) {
        if (name.includes('.')) {
            throw new Error(`Invalid database name: "${name}". ATTACH requires a plain name without dots.`);
        }
        const ident = quoteIdent(name);
        await this.run(`ATTACH DATABASE ? AS ${ident}`, path);
    }
    /** Detach a previously attached database (mirror of `Sqlo#detach`). */
    async detach(name) {
        await this.exec(`DETACH DATABASE ${quoteIdent(name)}`);
    }
    /** All attached databases with schema name and file path. */
    databaseList() {
        return this.all('PRAGMA database_list');
    }
    // ---- Backup ----
    /**
     * Create an online backup of the database to another file — the async
     * mirror of `Sqlo#backup`. Uses SQLite's `VACUUM INTO`, which takes a
     * consistent snapshot even while the database is in use.
     *
     * @param target File path of the backup to create.
     */
    backup(target) {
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
    close() {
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
    terminate() {
        this.#markDead(new Error('AsyncSqlo worker was terminated. Create a new AsyncSqlo instance.'));
        this.#worker.terminate();
    }
}

export { AsyncModel, AsyncQueryBuilder, AsyncSqlo, Model, MultiSqlo, QueryBuilder, SQLITE, Sqlo, columnDDL, generateMigrationSql, indexDDLs, isBusyError, isConstraintError, isFragment, isIdent, loadMigrations, loadMigrationsSync, loadTableDefSync, quoteIdent, quoteTable, raw, reflectTableSchema, schemaDiff, sql, tableDDL };
//# sourceMappingURL=index.js.map
