import assert from 'node:assert/strict';
import { AsyncSqlo, Sqlo } from '../dist/index.js';

if (process.argv.includes('--expect-unsupported')) {
  assert.throws(() => new Sqlo(':memory:'), /Unsupported Node\.js/);
  assert.throws(() => new AsyncSqlo(':memory:'), /Unsupported Node\.js/);
} else {
  const sync = new Sqlo({ path: ':memory:', open: false, readBigInts: true });
  assert.equal(sync.isOpen, false);
  sync.open();
  try {
    assert.equal(sync.isOpen, true);
    assert.equal(sync.get('PRAGMA foreign_keys').foreign_keys, 1n);
    assert.equal(sync.get('SELECT 9007199254740993 AS n').n, 9007199254740993n);
    assert.throws(() => sync.get('SELECT "not a column"'), /no such column/i);
  } finally {
    sync.close();
  }
  assert.equal(sync.isOpen, false);

  const async = new AsyncSqlo(':memory:', { readBigInts: true });
  try {
    assert.equal((await async.get('PRAGMA foreign_keys')).foreign_keys, 1n);
    await async.exec('CREATE TABLE sample (v INTEGER)');
    await async.transaction(async (outer) => {
      await outer.transaction(async (inner) => { await inner.run('INSERT INTO sample VALUES (9007199254740993)'); });
    });
    assert.deepEqual(await async.all('SELECT v FROM sample'), [{ v: 9007199254740993n }]);
  } finally {
    await async.close();
  }
}
console.log(`Checked Sqlo runtime contract on Node ${process.versions.node}`);
