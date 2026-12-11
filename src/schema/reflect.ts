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

import { quoteIdent, raw } from '../query/sql';
import type { Executor } from '../query/query-builder';
import type { ColumnDef, IndexDef, RefAction, TableDef } from './types';

interface PRAGMA_TableInfo {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

interface PRAGMA_IndexList {
  seq: number;
  name: string;
  unique: number;
  origin: string;
  partial: number;
}

interface PRAGMA_IndexInfo {
  seqno: number;
  cid: number;
  name: string | null;
}

interface PRAGMA_ForeignKey {
  id: number;
  seq: number;
  table: string;
  from: string;
  to: string | null;
  on_update: string;
  on_delete: string;
  match: string;
}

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
export function reflectTableSchema(exec: Executor, table: string): TableDef {
  const result = reflectRaw(exec, table);
  // Reflected column types come from PRAGMA at runtime and cannot be
  // statically verified against `SqliteType` — cast to the public `TableDef`.
  return result as TableDef;
}

/** Runtime implementation of `reflectTableSchema` with broad column typing. */
function reflectRaw(exec: Executor, table: string): TableDef<Record<string, ColumnDef<string>>> {
  // Split "schema.table" (attached database) from a bare "table" name.
  const parts = table.split('.');
  const schema = parts.length === 2 ? parts[0]! : 'main';
  const name = parts.length === 2 ? parts[1]! : table;
  const schemaIdent = quoteIdent(schema);
  const tableIdent = quoteIdent(name);
  // sqlite_master lives in each attached schema.
  const master = `${schemaIdent}.sqlite_master`;

  // One lookup serves existence, AUTOINCREMENT detection, and table options:
  // the CREATE TABLE SQL is the only reliable source for all three.
  const sqlRow = exec.prepare(
    `SELECT sql FROM ${master} WHERE type = ? AND name = ?`,
  ).get('table', name) as { sql: string } | undefined;
  if (!sqlRow) {
    throw new Error(`Table "${table}" does not exist.`);
  }

  // ---- Columns ----
  const colRows = exec.prepare(`PRAGMA ${schemaIdent}.table_info(${tableIdent})`).all() as unknown as PRAGMA_TableInfo[];
  const columns: Record<string, ColumnDef<string>> = {};
  for (const col of colRows) {
    const def: ColumnDef<string> = {
      type: col.type || 'TEXT', // SQLite reports '' for typeless columns
    };
    if (col.pk > 0) def.primaryKey = true;
    if (col.notnull === 1) def.notNull = true;
    if (col.dflt_value !== null) def.default = parseDefaultLiteral(col.dflt_value);
    columns[col.name] = def;
    columns[col.name] = def;
  }

  // Foreign keys are not in table_info, but foreign_key_list exposes them
  // (target table/column + ON DELETE / ON UPDATE actions). NO ACTION is the
  // default and is omitted so it compares equal to an absent option.
  const fkRows = exec
    .prepare(`PRAGMA ${schemaIdent}.foreign_key_list(${tableIdent})`)
    .all() as unknown as PRAGMA_ForeignKey[];
  for (const fk of fkRows) {
    const column = columns[fk.from];
    // ColumnDef carries a single reference; SQLite permits several on one
    // column, which no single TableDef can represent. Keep the first.
    if (column === undefined || column.references !== undefined || fk.to === null) continue;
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
  const idxRows = exec.prepare(`PRAGMA ${schemaIdent}.index_list(${tableIdent})`).all() as unknown as PRAGMA_IndexList[];
  const indexes: IndexDef[] = [];
  for (const idx of idxRows) {
    if (idx.origin === 'u') {
      // UNIQUE constraint → single column becomes `unique: true` on the
      // column; a multi-column constraint is preserved as a unique index (it
      // used to be dropped entirely, so schemaDiff kept trying to re-add it).
      const info = exec.prepare(`PRAGMA ${schemaIdent}.index_info(${quoteIdent(idx.name)})`).all() as unknown as PRAGMA_IndexInfo[];
      const cols = info
        .sort((a, b) => a.seqno - b.seqno)
        .map((i) => i.name)
        .filter((n): n is string => n !== null);
      if (cols.length === 1) {
        const col = columns[cols[0]!];
        if (col) col.unique = true;
      } else if (cols.length > 1) {
        indexes.push({ name: idx.name, columns: cols, unique: true });
      }
      continue;
    }
    // origin 'pk' (primary key) is already captured in column definitions.
    if (idx.origin !== 'c') continue;
    const info = exec.prepare(`PRAGMA ${schemaIdent}.index_info(${quoteIdent(idx.name)})`).all() as unknown as PRAGMA_IndexInfo[];
    const cols = info
      .sort((a, b) => a.seqno - b.seqno)
      .map((i) => i.name)
      .filter((n): n is string => n !== null);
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
function refAction(value: string): RefAction | undefined {
  return value === '' || value.toUpperCase() === 'NO ACTION' ? undefined : (value as RefAction);
}

/**
 * Replace quoted string literals and identifiers with empty placeholders, so
 * keyword scans only see real SQL keywords.
 */
function stripQuoted(sql: string): string {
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
function parseDefaultLiteral(text: string): unknown {
  const s = text.trim();
  if (/^null$/i.test(s)) return null;
  if (/^true$/i.test(s)) return 1;
  if (/^false$/i.test(s)) return 0;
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
