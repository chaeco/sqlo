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

import type { TableDef } from './types';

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
const FORBIDDEN_TYPE_KEYWORD_RE =
  /\b(PRIMARY|KEY|NOT|NULL|DEFAULT|UNIQUE|CHECK|REFERENCES|COLLATE|CONSTRAINT|AUTOINCREMENT|GENERATED|AS|WITHOUT|ROWID|STRICT)\b/i;

/** Types SQLite accepts in a STRICT table (case-insensitive). */
const STRICT_COLUMN_TYPES = new Set(['INT', 'INTEGER', 'REAL', 'TEXT', 'BLOB', 'ANY']);

const PLAIN_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_$]*$/;

/** Runtime guard: is `type` a safe SQLite type name for DDL emission? */
export function isSafeColumnType(type: unknown): type is string {
  return (
    typeof type === 'string' &&
    SAFE_COLUMN_TYPE_RE.test(type) &&
    !FORBIDDEN_TYPE_KEYWORD_RE.test(type)
  );
}

export function schemaHasReferences(schema: TableDef): boolean {
  return Object.values(schema.columns).some((col) => col.references !== undefined);
}

export function validateSchema(schema: TableDef): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  let primaryKeyCount = 0;

  if (!schema.name) {
    errors.push('Table name is required.');
  } else if (!/^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)?$/.test(schema.name)) {
    errors.push(
      `Invalid table name: "${schema.name}". ` +
      'Use "table" or "schema.table" (for attached databases).',
    );
  }

  const colNames = Object.keys(schema.columns);
  if (colNames.length === 0) {
    errors.push('At least one column is required.');
  }

  for (const name of colNames) {
    const col = schema.columns[name]!;
    if (col.primaryKey) primaryKeyCount++;
    if (!col.type) {
      errors.push(`Column "${name}" is missing a "type".`);
    } else if (!isSafeColumnType(col.type)) {
      errors.push(
        `Column "${name}": unsupported/unsafe type "${col.type}". ` +
          'Types must be a plain SQLite type name (letters, digits, spaces) with an optional ' +
          'numeric size, e.g. TEXT, INTEGER, VARCHAR(255), UNSIGNED BIG INT.',
      );
    } else if (!VALID_COLUMN_TYPES.has(col.type.toUpperCase())) {
      // SQLite accepts arbitrary type names (type affinity). Follow SQLite's
      // semantics but warn — a non-standard type name is often a typo.
      warnings.push(
        `Column "${name}" has a non-standard type "${col.type}". ` +
          'SQLite accepts it (type affinity), but ensure this is intentional.',
      );
    }

    if (col.autoIncrement && (!col.primaryKey || col.type.toUpperCase() !== 'INTEGER')) {
      errors.push(
        `Column "${name}": autoIncrement requires type INTEGER and primaryKey=true.`,
      );
    }

    if (schema.withoutRowId && col.autoIncrement) {
      errors.push(
        `Column "${name}": AUTOINCREMENT is not allowed in a WITHOUT ROWID table.`,
      );
    }

    if (col.default !== undefined && typeof col.default === 'object' && col.default !== null) {
      const defaultParams = (col.default as { params?: readonly unknown[] }).params;
      if (Array.isArray(defaultParams) && defaultParams.length > 0) {
        errors.push(
          `Column "${name}": DEFAULT clause cannot contain bound parameters. ` +
          'Use a plain SQL fragment without params, e.g. sql`(datetime(\'now\'))`.',
        );
      }
    }

    if (schema.strict && typeof col.type === 'string' && isSafeColumnType(col.type)) {
      if (!STRICT_COLUMN_TYPES.has(col.type.toUpperCase())) {
        errors.push(
          `Column "${name}": type "${col.type}" is not allowed in a STRICT table. ` +
          'STRICT tables only accept INT, INTEGER, REAL, TEXT, BLOB or ANY.',
        );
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
      errors.push(
        `Column "${name}": CHECK constraint cannot contain bound parameters.`,
      );
    }
  }

  // A composite primary key is legal (and required by most WITHOUT ROWID
  // tables), but AUTOINCREMENT only works on the single INTEGER PRIMARY KEY.
  if (primaryKeyCount > 1) {
    const autoIncrementColumns = colNames.filter((n) => schema.columns[n]!.autoIncrement);
    if (autoIncrementColumns.length > 0) {
      errors.push(
        `Table "${schema.name}": AUTOINCREMENT cannot be combined with a composite primary key ` +
        `(column "${autoIncrementColumns[0]}").`,
      );
    }
  }

  if (schema.withoutRowId && primaryKeyCount === 0) {
    errors.push(
      `Table "${schema.name}": WITHOUT ROWID requires a PRIMARY KEY.`,
    );
  }

  // Validate indexes
  if (schema.indexes) {
    const idxNames = new Set<string>();
    for (const idx of schema.indexes) {
      if (!PLAIN_IDENT_RE.test(idx.name)) {
        errors.push(
          `Invalid index name: "${idx.name}". Use a plain SQL identifier.`,
        );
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
      const chk = schema.checks[i]!;
      if (typeof chk !== 'string' && chk.params.length > 0) {
        errors.push(
          `CHECK constraint #${i} on table "${schema.name}" cannot contain bound parameters.`,
        );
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
export function registerIndexes(schema: TableDef, owners: Map<string, string>): void {
  if (!schema.indexes?.length) return;
  const dot = schema.name.indexOf('.');
  const namespace = dot < 0 ? 'main' : schema.name.slice(0, dot);
  const table = schema.name.slice(dot + 1).toLowerCase();
  const keys = schema.indexes.map(({ name }) => {
    const key = `${namespace}.${name}`.toLowerCase();
    const owner = owners.get(key);
    if (owner !== undefined && owner.slice(owner.indexOf('.') + 1).toLowerCase() !== table) {
      throw new Error(
        `Index name "${name}" is already used by table "${owner}" in schema ` +
        `"${namespace}". SQLite index names are per-schema — reusing one ` +
        'would silently skip creating the second index.',
      );
    }
    return key;
  });
  for (const key of keys) owners.set(key, schema.name);
}
