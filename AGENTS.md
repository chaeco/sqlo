# Contribution rules for @chaeco/sqlo

## API and implementation

- Keep the package SQLite-only, ESM-only and compatible with the Node 22.x release line from 22.18.0 and Node 24.4.0 or newer. Verify the explicit minimum versions against the built package, including native SQLite constraint and integer behavior.
- Use strict TypeScript with exact optional property types. Do not expose implicit or explicit any in public signatures.
- Add public exports explicitly in `src/index.ts`. Separate type-only exports. Use the Node prefix for built-in modules.
- Match the surrounding two-space indentation, single quotes, semicolons and trailing commas. Explain why non-obvious behavior is necessary rather than restating the code.
- Bind SQL values and quote identifiers. Normalize booleans at the bind boundary; preserve the numeric read representation.
- Require a valid, non-empty predicate for filtered updates and deletes. Keep full-table operations explicit.
- Keep schema changes explicit. Never alter existing tables from model registration or sync. Report changes that require a manual rebuild as warnings.
- Check index name ownership per schema on both sync and async connections. Reject collisions without reserving names for a failed definition.
- Keep migrations forward-only and immutable once applied. Validate their checksums before applying pending work.
- Key prepared statements by exact SQL text. Invalidate after schema changes, attachment changes and migrations. Document manual invalidation after raw DDL.
- Preserve SQLite error metadata. Throw actionable errors without inventing new error codes. Use the SQLO prefix for process warnings.
- Avoid competing synchronous writers on one event loop. Retry only busy errors, not locked errors. Preserve worker transaction isolation and bind models to explicit transaction handles. Reject expired scopes and overlapping sibling savepoints; allow properly awaited nested transactions.
- Close evicted tenant connections in least-recently-used order and avoid reusing closed references.

## Documentation and verification

- Keep both READMEs equivalent. Document every public export in the English README and `llms.txt`; check every linked path.
- Change versions, dependencies and engine requirements only for a release, with a changelog entry.
- Never hand-edit generated artifacts. Rebuild `dist/` before testing, include published entry points and exclude compiled tests from the package. Generate `llms-full.txt` twice and verify identical output.
- Add behavior and regression tests to the corresponding suite in `test/`. Use isolated databases, import source modules in TypeScript and exercise the compiled package.
- Pass the build, full test suite, type checks, lint, README checks and documentation freshness gate. Maintain at least 99% line, 94% branch and 98% function coverage.
- Build and run `examples/basic` against the rebuilt package.
