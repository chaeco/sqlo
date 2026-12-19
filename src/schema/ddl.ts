/**
 * DDL (Data Definition Language) generators.
 * Translates a TableDef into CREATE TABLE / CREATE INDEX statements.
 */

import type { ColumnDef, TableDef, SqlFragment } from './types';
import { isFragment, quoteIdent, isValidIdent } from '../query/sql';
import { isSafeColumnType } from './validate';

// ---------------------------------------------------------------------------
// Fragment coercion
// ---------------------------------------------------------------------------

/**
 * Coerce a CHECK/WHERE expression to a SqlFragment.
 * Plain strings are treated as raw SQL with no bound params.
 */
function toFragment(x: SqlFragment | string): SqlFragment {
  if (typeof x === 'string') {
    return { text: x, params: [] } as unknown as SqlFragment;
  }
  return x;
}

// ---------------------------------------------------------------------------
// Literal → SQLite default value representation
// ---------------------------------------------------------------------------

function escapeDefaultLiteral(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (isFragment(value)) {
    if (value.params.length > 0) {
      throw new Error(
        'DEFAULT clause cannot contain bound parameters. ' +
        'Use a plain SQL fragment without params, e.g. sql`(datetime(\'now\'))`.',
      );
    }
    return value.text;
  }
  // string
  const s = String(value);
  return `'${s.replace(/'/g, "''")}'`;
}



// ---------------------------------------------------------------------------
// Column DDL
// ---------------------------------------------------------------------------

/**
 * Generate the column definition fragment (everything after the column
 * name) for a single column: type, constraints, defaults, CHECK, and
 * foreign key references.
 *
 * @param col The column definition.
 * @returns A fragment like `TEXT NOT NULL DEFAULT 'draft'` or
 *   `INTEGER PRIMARY KEY AUTOINCREMENT`.
 */
export interface ColumnDDLOptions {
  /**
   * Omit the column-level PRIMARY KEY clause. Used when a table has a
   * composite primary key: SQLite only accepts a table-level constraint in
   * that case. AUTOINCREMENT is impossible without PRIMARY KEY and is
   * therefore omitted too (validation rejects that combination earlier).
   */
  omitPrimaryKey?: boolean;
}

export function columnDDL(col: ColumnDef<string>, options?: ColumnDDLOptions): string {
  const parts: string[] = [];

  // The type is emitted verbatim, so reject anything that could carry SQL
  // metacharacters even when a schema bypassed `define()`/`validateSchema`.
  if (!isSafeColumnType(col.type)) {
    throw new Error(
      `Invalid/unsafe column type: "${String(col.type)}". ` +
        'Types must be a plain SQLite type name (letters, digits, spaces) with an optional numeric size.',
    );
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
    if (col.autoIncrement) parts.push('AUTOINCREMENT');
  }
  if (col.notNull) parts.push('NOT NULL');
  if (col.unique) parts.push('UNIQUE');
  if (col.collate !== undefined) {
    // Collation names are emitted as bare identifiers — validate so a
    // hostile value can't inject DDL. Built-ins: BINARY / NOCASE / RTRIM;
    // custom collations (registered via extensions) must be plain identifiers.
    if (!isValidIdent(col.collate)) {
      throw new Error(
        `Invalid collation name: "${col.collate}". ` +
        'Must be a plain SQL identifier (e.g. BINARY, NOCASE, RTRIM).',
      );
    }
    parts.push(`COLLATE ${col.collate}`);
  }
  if (col.default !== undefined) parts.push(`DEFAULT ${escapeDefaultLiteral(col.default)}`);
  if (col.check) {
    const chk = toFragment(col.check);
    if (chk.params.length > 0) {
      throw new Error(
        `Column CHECK constraint cannot contain bound parameters.`,
      );
    }
    parts.push(`CHECK (${chk.text})`);
  }

  if (col.references) {
    const ref = col.references;
    let clause = `REFERENCES ${quoteIdent(ref.table)}(${quoteIdent(ref.column)})`;
    if (ref.onDelete) clause += ` ON DELETE ${ref.onDelete}`;
    if (ref.onUpdate) clause += ` ON UPDATE ${ref.onUpdate}`;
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
export function tableDDL(schema: TableDef): string {
  const lines: string[] = [];
  const colNames = Object.keys(schema.columns);

  // A composite primary key can only be expressed as a table-level
  // constraint. Emitting PRIMARY KEY on every column would make SQLite
  // reject the DDL ("table has more than one primary key") and would make
  // WITHOUT ROWID tables — whose primary key is usually composite —
  // impossible to create.
  const pkColumns = colNames.filter((name) => schema.columns[name]!.primaryKey);
  const compositePk = pkColumns.length > 1;
  if (schema.withoutRowId) {
    const auto = colNames.find((name) => schema.columns[name]!.autoIncrement);
    if (auto !== undefined) {
      throw new Error(`Column "${auto}": AUTOINCREMENT is not allowed in a WITHOUT ROWID table.`);
    }
  }
  if (compositePk) {
    const auto = pkColumns.find((name) => schema.columns[name]!.autoIncrement);
    if (auto !== undefined) {
      throw new Error(
        `Column "${auto}": AUTOINCREMENT cannot be combined with a composite primary key.`
      );
    }
  }

  for (const name of colNames) {
    const col = schema.columns[name]!;
    const columnOptions = compositePk ? { omitPrimaryKey: true } : undefined;
    lines.push(`  ${quoteIdent(name)} ${columnDDL(col, columnOptions)}`);
  }

  if (compositePk) {
    lines.push(`  PRIMARY KEY (${pkColumns.map((c) => quoteIdent(c)).join(', ')})`);
  }

  // Table-level CHECK constraints
  if (schema.checks) {
    for (let i = 0; i < schema.checks.length; i++) {
      const chk = toFragment(schema.checks[i]!);
      if (chk.params.length > 0) {
        throw new Error(
          `CHECK constraint #${i} on table "${schema.name}" cannot contain bound parameters.`,
        );
      }
      lines.push(`  CONSTRAINT "chk_${schema.name}_${i}" CHECK (${chk.text})`);
    }
  }

  const body = lines.join(',\n');
  let sql = `CREATE TABLE IF NOT EXISTS ${quoteIdent(schema.name)} (\n${body}\n)`;

  // SQLite table options are comma-separated. `STRICT WITHOUT ROWID` is a
  // syntax error; `WITHOUT ROWID, STRICT` is the documented spelling.
  const tableOptions: string[] = [];
  if (schema.withoutRowId) tableOptions.push('WITHOUT ROWID');
  if (schema.strict) tableOptions.push('STRICT');
  if (tableOptions.length > 0) sql += ` ${tableOptions.join(', ')}`;

  return sql;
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
export function indexDDLs(schema: TableDef): string[] {
  if (!schema.indexes || schema.indexes.length === 0) return [];

  // SQLite qualifies the index, not the table, in CREATE INDEX statements.
  const dot = schema.name.indexOf('.');
  const prefix = schema.name.slice(0, dot + 1);
  const table = quoteIdent(schema.name.slice(dot + 1));
  return schema.indexes.map((idx) => {
    const colList = idx.columns.map((c) => {
      if (typeof c === 'string') return quoteIdent(c);
      // Direction is emitted unquoted — whitelist it (runtime callers may
      // pass arbitrary strings that TypeScript can't see).
      const dir = c.direction?.toUpperCase();
      if (dir !== undefined && dir !== 'ASC' && dir !== 'DESC') {
        throw new Error(
          `Invalid index direction "${c.direction}" for index "${idx.name}". Expected "ASC" or "DESC".`,
        );
      }
      return `${quoteIdent(c.name)}${dir ? ` ${dir}` : ''}`;
    }).join(', ');
    const unique = idx.unique ? 'UNIQUE ' : '';
    let sql = `CREATE ${unique}INDEX IF NOT EXISTS ${quoteIdent(prefix + idx.name)} ON ${table} (${colList})`;
    if (idx.where) {
      const predicate = toFragment(idx.where);
      if (predicate.params.length > 0) {
        throw new Error(
          `Index "${idx.name}": WHERE clause cannot contain bound parameters.`,
        );
      }
      sql += ` WHERE ${predicate.text}`;
    }
    return sql;
  });
}
