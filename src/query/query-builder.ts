/**
 * Fluent SQLite query builder.
 * Generates SELECT statements with parameter binding.
 */

import type { SqlFragment, WhereExpr, WhereOps, WhereCondition, JoinClause, OrderDir } from '../schema/types';
import { SQL_FRAGMENT } from '../schema/types';
import { isFragment, quoteIdent, quoteTable } from './sql';

// ---------------------------------------------------------------------------
// Internal query state
// ---------------------------------------------------------------------------

interface SqlPart {
  text: string;
  params: unknown[];
}

interface SelectItem extends SqlPart {
  /** True for a plain identifier (the only shape COUNT(DISTINCT col) can use). */
  simple: boolean;
}

interface QBState {
  selectCols: SelectItem[] | null;
  distinct: boolean;
  table: string;
  joins: JoinClause[];
  whereGroups: WhereCondition[];
  groupBys: SqlPart[];
  havings: WhereCondition[];
  orderBys: { col: string; dir: string; params: unknown[] }[];
  limitV: number | null;
  offsetV: number | null;
}

// ---------------------------------------------------------------------------
// Executor — the callback that runs a prepared statement
// ---------------------------------------------------------------------------

export interface Executor {
  /**
   * Prepare a SQL statement and expose its bound execution methods.
   * Implemented by `Sqlo`; every generated query flows through here so that
   * all values are passed as bound parameters.
   */
  prepare(sql: string): {
    all(...params: unknown[]): Record<string, unknown>[];
    get(...params: unknown[]): Record<string, unknown> | undefined;
    run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  };
  /**
   * Run a function inside a transaction. Optional — when absent, batch
   * operations such as Model#insertMany fall back to individual statements.
   */
  transaction?<T>(fn: () => T): T;
}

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
export class QueryBuilder<Row extends Record<string, unknown> = Record<string, unknown>> {
  #s: QBState;
  readonly #exec: Executor;

  /**
   * @param exec Executor that runs prepared statements (usually a Sqlo).
   * @param table Table name to query (`"table"` or `"schema.table"`).
   */
  constructor(exec: Executor, table: string) {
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
  select(...cols: (string | SqlFragment)[]): this {
    this.#s.selectCols = cols.map((c) =>
      typeof c === 'string'
        ? { text: quoteIdent(c), params: [], simple: true }
        : { text: c.text, params: [...c.params], simple: false },
    );
    return this;
  }

  /** Emit `SELECT DISTINCT` to de-duplicate result rows. */
  distinct(): this {
    this.#s.distinct = true;
    return this;
  }

  // ---- JOIN ----

  #join(type: JoinClause['type'], table: string, on: SqlFragment): this {
    this.#s.joins.push({ type, table, on });
    return this;
  }

  /** INNER JOIN `table` on a `sql\`...\`` ON clause. */
  join(table: string, on: SqlFragment): this {
    return this.#join('INNER', table, on);
  }

  /** LEFT JOIN `table` on a `sql\`...\`` ON clause. */
  leftJoin(table: string, on: SqlFragment): this {
    return this.#join('LEFT', table, on);
  }

  /** RIGHT JOIN `table` on a `sql\`...\`` ON clause. */
  rightJoin(table: string, on: SqlFragment): this {
    return this.#join('RIGHT', table, on);
  }

  /** FULL OUTER JOIN `table` on a `sql\`...\`` ON clause. */
  fullJoin(table: string, on: SqlFragment): this {
    return this.#join('FULL', table, on);
  }

  // ---- WHERE ----

  /**
   * Add a condition combined with the existing ones via AND.
   * Accepts a plain-object expression (`{ age: { gte: 18 } }`, `{ id: [1,2] }`,
   * `{ name: null }`) or a `sql\`...\`` fragment.
   */
  where(cond: WhereExpr<Row> | SqlFragment): this {
    this.#s.whereGroups.push({ type: 'AND', fragments: this.#objectToFragments(cond) });
    return this;
  }

  /**
   * Add a condition combined with the existing ones via OR.
   * Same accepted shapes as `where()`.
   */
  orWhere(cond: WhereExpr<Row> | SqlFragment): this {
    this.#s.whereGroups.push({ type: 'OR', fragments: this.#objectToFragments(cond) });
    return this;
  }

  /**
   * Append a raw SQL fragment as an AND condition (no param binding).
   * Prefer `where(sql\`...\`)` for safety.
   */
  raw(fragment: SqlFragment | string): this {
    const frag = typeof fragment === 'string'
      ? { text: fragment, params: [], $$sql: true } as unknown as SqlFragment
      : fragment;
    this.#s.whereGroups.push({ type: 'AND', fragments: [parenWrap(frag)] });
    return this;
  }

  // ---- GROUP / HAVING / ORDER ----

  /** GROUP BY the given columns (quoted as identifiers). */
  groupBy(...cols: (string | SqlFragment)[]): this {
    this.#s.groupBys.push(
      ...cols.map((c) =>
        typeof c === 'string'
          ? { text: quoteIdent(c), params: [] }
          : { text: c.text, params: [...c.params] },
      ),
    );
    return this;
  }

  /** HAVING condition on aggregated groups — same shapes as `where()`. */
  having(cond: WhereExpr<Row> | SqlFragment): this {
    this.#s.havings.push({ type: 'AND', fragments: this.#objectToFragments(cond) });
    return this;
  }

  /**
   * ORDER BY a column (quoted) or a `sql\`...\`` fragment, with an optional
   * direction (`'ASC'` default, or `'DESC'`).
   */
  orderBy(col: string | SqlFragment, dir: OrderDir = 'ASC'): this {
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
  limit(n: number): this {
    if (!Number.isInteger(n) || n < -1) {
      throw new Error(`Invalid limit: ${String(n)}. Expected an integer >= -1.`);
    }
    this.#s.limitV = n;
    return this;
  }

  /** OFFSET the result window (bound as a parameter; usually paired with `limit()`). */
  offset(n: number): this {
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
  buildWhere(): { clause: string; params: unknown[] } {
    const params: unknown[] = [];
    const clause = this.#buildWhereClauses(this.#s.whereGroups, params);
    return { clause, params };
  }

  /**
   * Returns the compiled SQL string and bound parameters.
   */
  toSql(): { sql: string; params: unknown[] } {
    const parts: string[] = [];
    const params: unknown[] = [];

    // SELECT
    let select = 'SELECT ';
    if (this.#s.distinct) select += 'DISTINCT ';
    if (this.#s.selectCols && this.#s.selectCols.length > 0) {
      select += this.#s.selectCols.map((c) => c.text).join(', ');
      // SELECT-list parameters come first in the statement text, so they
      // must be bound before JOIN / WHERE / ... parameters.
      for (const c of this.#s.selectCols) params.push(...c.params);
    } else {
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
    if (whereSql) parts.push(whereSql);

    // GROUP BY
    if (this.#s.groupBys.length > 0) {
      parts.push(`GROUP BY ${this.#s.groupBys.map((g) => g.text).join(', ')}`);
      for (const g of this.#s.groupBys) params.push(...g.params);
    }

    // HAVING
    const havingSql = this.#buildWhereClauses(this.#s.havings, params, 'HAVING');
    if (havingSql) parts.push(havingSql);

    // ORDER BY
    if (this.#s.orderBys.length > 0) {
      parts.push(`ORDER BY ${this.#s.orderBys.map((o) => `${o.col} ${o.dir}`).join(', ')}`);
      for (const o of this.#s.orderBys) params.push(...o.params);
    }

    // LIMIT / OFFSET. SQLite rejects a bare OFFSET, so an offset without a
    // limit compiles to `LIMIT -1 OFFSET ?` (SQLite's documented "no limit"
    // form).
    if (this.#s.limitV !== null) {
      parts.push('LIMIT ?');
      params.push(this.#s.limitV);
    } else if (this.#s.offsetV !== null) {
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
  buildFirstSql(): { sql: string; params: unknown[] } {
    return this.#clone().limit(1).toSql();
  }

  /**
   * Compile the `count()` query — COUNT(*) over the current builder.
   * Pure: never executes. Shared with the async `AsyncQueryBuilder`.
   */
  buildCountSql(): { sql: string; params: unknown[] } {
    const params: unknown[] = [];
    let countSql: string;

    // Anything that changes which rows the builder returns — a join, a
    // GROUP BY / HAVING, a LIMIT / OFFSET, or a projection DISTINCT cannot
    // be reduced to COUNT(*) — is counted by wrapping the compiled query.
    const needsSubquery =
      this.#s.groupBys.length > 0 ||
      this.#s.havings.length > 0 ||
      this.#s.joins.length > 0 ||
      this.#s.limitV !== null ||
      this.#s.offsetV !== null ||
      (this.#s.distinct &&
        !(
          this.#s.selectCols &&
          this.#s.selectCols.length === 1 &&
          this.#s.selectCols[0]!.simple
        ));

    if (needsSubquery) {
      // Wrap in subquery to handle GROUP BY / JOIN row multiplication
      const inner = this.toSql();
      countSql = `SELECT COUNT(*) AS "c" FROM (${inner.sql})`;
      params.push(...inner.params);
    } else if (this.#s.distinct) {
      // needsSubquery is false here, so DISTINCT is over exactly one plain
      // projected column — the cheap COUNT(DISTINCT col) form.
      const colText = this.#s.selectCols![0]!.text;
      countSql = `SELECT COUNT(DISTINCT ${colText}) AS "c" FROM ${quoteTable(this.#s.table)}`;
      const whereClause = this.#buildWhereClauses(this.#s.whereGroups, params);
      if (whereClause) countSql += ` ${whereClause}`;
    } else {
      countSql = `SELECT COUNT(*) AS "c" FROM ${quoteTable(this.#s.table)}`;
      const whereClause = this.#buildWhereClauses(this.#s.whereGroups, params);
      if (whereClause) countSql += ` ${whereClause}`;
    }

    return { sql: countSql, params };
  }

  /**
   * Compile the `pluck(col)` query — a SELECT of a single column copy of the
   * current builder. Pure: never executes. Shared with the async
   * `AsyncQueryBuilder`.
   */
  buildPluckSql<C extends keyof Row>(col: C): { sql: string; params: unknown[] } {
    return this.#clone().select(col as string).toSql();
  }

  // ---- Execute ----

  /**
   * Execute and return all matching rows.
   */
  all(): Row[] {
    const { sql, params } = this.toSql();
    const stmt = this.#exec.prepare(sql);
    return stmt.all(...params) as Row[];
  }

  /**
   * Execute and return the first row, or undefined if none.
   * Does not mutate the builder — the underlying LIMIT 1 is applied on a
   * copy, so the builder stays reusable afterwards.
   */
  first(): Row | undefined {
    const { sql, params } = this.buildFirstSql();
    const stmt = this.#exec.prepare(sql);
    return stmt.get(...params) as Row | undefined;
  }

  /**
   * Execute COUNT query.
   */
  count(): number {
    const { sql, params } = this.buildCountSql();
    const stmt = this.#exec.prepare(sql);
    const row = stmt.get(...params) as { c: number | bigint } | undefined;
    // Coerce: with readBigInts the driver returns a bigint, but COUNT never
    // exceeds the safe-integer range in realistic use — surface a number.
    return row?.c === undefined ? 0 : Number(row.c);
  }

  /**
   * Execute and return values of a single column.
   * Does not mutate the builder — projection is applied on a copy.
   */
  pluck<C extends keyof Row>(col: C): Row[C][] {
    const { sql, params } = this.buildPluckSql(col);
    const stmt = this.#exec.prepare(sql);
    const rows = stmt.all(...params) as Row[];
    return rows.map((r) => r[col]);
  }

  // ---- Internal helpers ----

  /**
   * Return a shallow copy of this builder with the same query state.
   * Used by terminal methods (first, pluck) so they don't mutate the
   * original builder, keeping it reusable for further chaining.
   */
  #clone(): QueryBuilder<Row> {
    const copy = new QueryBuilder<Row>(this.#exec, this.#s.table);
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

  #buildWhereClauses(
    groups: WhereCondition[],
    params: unknown[],
    keyword: 'WHERE' | 'HAVING' = 'WHERE',
  ): string {
    // Drop empty groups (e.g. `where({})`) BEFORE pairing conditions with
    // operators. Previously an empty group was skipped while building the SQL
    // but still consumed an index in the operator loop, so a later OR could be
    // silently turned into an AND.
    const nonEmpty = groups.filter((g) => g.fragments.length > 0);
    if (nonEmpty.length === 0) return '';

    const groupSqls: string[] = nonEmpty.map((group) =>
      group.fragments
        .map((f) => {
          params.push(...f.params);
          return f.text;
        })
        .join(' AND '),
    );

    // Build the group join left-to-right (the order the caller chained the
    // conditions). When the operator changes, the accumulated result needs
    // parentheses only if it is already compound — a single simple condition
    // does not ("a AND b OR c" is not the same as "(a AND b) OR c", but
    // "a AND b" where a/b are single conditions is fine).
    //
    // Compound-ness is tracked structurally, never by scanning SQL text: a
    // fragment may legitimately contain the words AND/OR inside a string
    // literal or subquery.
    let result = groupSqls[0]!;
    let lastOp = nonEmpty[0]!.type;
    let compound = nonEmpty[0]!.fragments.length > 1;

    for (let i = 1; i < nonEmpty.length; i++) {
      const op = nonEmpty[i]!.type;
      const cur = groupSqls[i]!;
      if (op === lastOp) {
        result += ` ${op} ${cur}`;
      } else {
        if (compound) result = `(${result})`;
        result += ` ${op} ${cur}`;
        lastOp = op;
      }
      compound = true;
    }

    return `${keyword} ${result}`;
  }

  #objectToFragments(cond: WhereExpr<Row> | SqlFragment): SqlFragment[] {
    // A caller-supplied fragment may mix AND/OR at any precedence. Wrapping
    // it keeps its internal semantics when it is combined with other
    // conditions ("a OR b" AND c must not become "a OR b AND c").
    if (isFragment(cond)) return [parenWrap(cond)];

    const fragments: SqlFragment[] = [];
    const entries = Object.entries(cond as Record<string, unknown>);

    for (const [key, val] of entries) {
      if (val === undefined) continue;
      const col = quoteIdent(key);
      fragments.push(this.#valueToFragment(col, val));
    }

    return fragments;
  }

  #valueToFragment(col: string, val: unknown): SqlFragment {
    // null
    if (val === null) {
      return { text: `${col} IS NULL`, params: [] } as unknown as SqlFragment;
    }

    // array → IN
    if (Array.isArray(val)) {
      if (val.length === 0) {
        return { text: '0', params: [] } as unknown as SqlFragment;
      }
      const placeholders = val.map(() => '?').join(', ');
      return { text: `${col} IN (${placeholders})`, params: extractValues(val) } as unknown as SqlFragment;
    }

    // Binary column values (BLOB) are scalars, not operator objects. Without
    // this they would be read as an operator map with numeric keys and throw
    // "Unknown where operator: 0".
    if (val instanceof Uint8Array) {
      return { text: `${col} = ?`, params: [val] } as unknown as SqlFragment;
    }

    // WhereOps object
    if (typeof val === 'object' && val !== null) {
      // Only a plain object can describe operators. Anything else (Date, Map,
      // Set, class instance, ...) is a mistake; silently treating it as an
      // empty operator set used to produce `1` (match EVERY row) and turn a
      // scoped update/delete into a full-table one.
      if (!isPlainObject(val)) {
        throw new Error(
          `Invalid WHERE value for column "${col}": expected a scalar, an array, a binary value, ` +
          `or an operator object, got ${describeValue(val)}. ` +
          'Wrap raw SQL expressions in a sql fragment instead.',
        );
      }
      const ops = val as WhereOps<unknown>;
      const fragments: { text: string; params: unknown[] }[] = [];

      for (const [op, opVal] of Object.entries(ops)) {
        if (opVal === undefined) continue;
        const f = this.#opToFragment(col, op, opVal);
        if (f) fragments.push(f);
      }

      if (fragments.length === 0) {
        // An operator object with no effective operator must never degrade to
        // a match-all condition: `{ eq: undefined }` would otherwise filter
        // nothing and affect every row.
        throw new Error(
          `Empty WHERE condition for column "${col}": an operator object must set at least ` +
          'one operator (eq, ne, gt, gte, lt, lte, like, notLike, glob, notGlob, in, notIn, ' +
          'between, is, isNot, isNull, notNull).',
        );
      }

      // Multiple ops on same column: AND-join them
      const combined = fragments.map((f) => f.text).join(' AND ');
      const paramList = fragments.flatMap((f) => f.params);
      return { text: combined, params: paramList } as unknown as SqlFragment;
    }

    // plain value: col = ?
    return { text: `${col} = ?`, params: [val] } as unknown as SqlFragment;
  }

  #opToFragment(col: string, op: string, val: unknown): { text: string; params: unknown[] } | null {
    switch (op) {
      case 'eq':   return { text: `${col} = ?`, params: [val] };
      case 'ne':   return { text: `${col} <> ?`, params: [val] };
      case 'gt':   return { text: `${col} > ?`, params: [val] };
      case 'gte':  return { text: `${col} >= ?`, params: [val] };
      case 'lt':   return { text: `${col} < ?`, params: [val] };
      case 'lte':  return { text: `${col} <= ?`, params: [val] };
      case 'like':   return { text: `${col} LIKE ?`, params: [val] };
      case 'notLike': return { text: `${col} NOT LIKE ?`, params: [val] };
      case 'glob':   return { text: `${col} GLOB ?`, params: [val] };
      case 'notGlob': return { text: `${col} NOT GLOB ?`, params: [val] };
      case 'in': {
        const arr = requireArray(op, val);
        if (arr.length === 0) return { text: '0', params: [] };
        const ph = arr.map(() => '?').join(', ');
        return { text: `${col} IN (${ph})`, params: extractValues(arr) };
      }
      case 'notIn': {
        const arr = requireArray(op, val);
        if (arr.length === 0) return { text: '1', params: [] };
        const ph = arr.map(() => '?').join(', ');
        return { text: `${col} NOT IN (${ph})`, params: extractValues(arr) };
      }
      case 'between': {
        const pair = requireArray(op, val);
        if (pair.length !== 2) {
          throw new Error(
            `Where operator "between" requires a [min, max] tuple with exactly 2 elements, ` +
            `got ${pair.length}.`,
          );
        }
        return { text: `${col} BETWEEN ? AND ?`, params: [pair[0], pair[1]] };
      }
      case 'is':    return { text: `${col} IS ?`, params: [val] };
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

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Parenthesize a caller-supplied fragment so its internal AND/OR precedence
 * cannot leak when the builder combines it with other conditions. The
 * fragment brand is preserved so nested `sql` template interpolation still
 * recognizes it as SQL (not a bound value).
 */
function parenWrap(fragment: SqlFragment): SqlFragment {
  // A fragment with a single predicate (`age > 18`) needs no parentheses —
  // keeping it bare preserves readable SQL. Only a top-level AND/OR can
  // change meaning when the fragment is combined with other conditions.
  if (!hasTopLevelBooleanOperator(fragment.text)) return fragment;
  return {
    [SQL_FRAGMENT]: true as const,
    text: `(${fragment.text})`,
    params: fragment.params,
  } as unknown as SqlFragment;
}

/**
 * Does `text` contain a top-level (unparenthesized, unquoted) AND or OR?
 * Used to decide whether a caller-supplied boolean fragment must be
 * parenthesized before it is AND/OR-joined with other conditions.
 */
function hasTopLevelBooleanOperator(text: string): boolean {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i++;
      while (i < text.length) {
        if (text[i] === quote) {
          if (text[i + 1] === quote) { i++; } else { break; }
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
    if (ch === '(') { depth++; continue; }
    if (ch === ')') { if (depth > 0) depth--; continue; }
    if (depth !== 0) continue;
    if ((ch === 'A' || ch === 'a' || ch === 'O' || ch === 'o')) {
      const match = /^(AND|OR)\b/i.exec(text.slice(i));
      if (match) {
        const before = i === 0 ? '' : text[i - 1]!;
        if (before === '' || !/[A-Za-z0-9_$]/.test(before)) return true;
      }
    }
  }
  return false;
}

function extractValues(arr: readonly unknown[]): unknown[] {
  return arr as unknown[];
}

/** Is `v` a plain object (object literal or `Object.create(null)`)? */
function isPlainObject(v: unknown): boolean {
  if (typeof v !== 'object' || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Human-readable description of an unexpected WHERE value. */
function describeValue(v: unknown): string {
  if (v instanceof Date) return 'a Date';
  if (v instanceof Map) return 'a Map';
  if (v instanceof Set) return 'a Set';
  const name = (v as { constructor?: { name?: string } })?.constructor?.name;
  return name && name !== 'Object' ? `an instance of ${name}` : typeof v;
}

/** Validate that an operator value is an array with a clear error message. */
function requireArray(op: string, val: unknown): readonly unknown[] {
  if (!Array.isArray(val)) {
    throw new Error(
      `Where operator "${op}" requires an array, got ${val === null ? 'null' : typeof val}.`,
    );
  }
  return val;
}