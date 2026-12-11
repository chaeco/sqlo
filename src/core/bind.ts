/**
 * Parameter binding normalization.
 *
 * node:sqlite rejects `boolean` values ("Provided value cannot be bound..."),
 * but `BOOLEAN` is a documented column type in this ORM (stored as INTEGER
 * per SQLite type affinity). Coerce at the binding boundary so `true`/`false`
 * work everywhere — inserts, updates, where clauses — instead of surfacing an
 * opaque driver error. All other values pass through untouched.
 */

export function toBindable(value: unknown): unknown {
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

export function toBindables(params: readonly unknown[]): unknown[] {
  // Hot path: the overwhelming majority of statements have no booleans.
  // Avoid allocating a new array unless a coercion is actually required.
  let hasBoolean = false;
  for (const param of params) {
    if (typeof param === 'boolean') {
      hasBoolean = true;
      break;
    }
  }
  if (!hasBoolean) return params as unknown[];
  return params.map(toBindable);
}
