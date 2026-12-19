import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncSqlo, type AsyncTransaction } from '../src/index.ts';

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe('AsyncSqlo transaction scope lifetime', () => {
  it('rejects escaping handles and their models without writing into a later transaction', async (t) => {
    const db = new AsyncSqlo(':memory:');
    t.after(() => db.close());
    const notes = db.define({ name: 'notes', columns: { body: { type: 'TEXT' } } });
    await notes.sync();
    let escaped!: AsyncTransaction;
    let bound!: typeof notes;
    await db.transaction(async (tx) => {
      escaped = tx;
      bound = tx.model(notes);
      await bound.insert({ body: 'kept' });
    });

    await assert.rejects(escaped.run('INSERT INTO notes VALUES (?)', 'outside'), /scope has ended/);
    await assert.rejects(bound.insert({ body: 'escaped model' }), /scope has ended/);
    await assert.rejects(escaped.transaction(async () => {}), /scope has ended/);
    assert.throws(() => escaped.model(notes), /scope has ended/);
    await db.transaction(async (tx) => {
      await assert.rejects(escaped.get('SELECT 1'), /scope has ended/);
      await tx.run('INSERT INTO notes VALUES (?)', 'later');
    });
    assert.deepEqual(await db.all('SELECT body FROM notes ORDER BY rowid'), [
      { body: 'kept' }, { body: 'later' },
    ]);
  });

  it('rejects sibling overlap and outer statements while an inner scope is running', async (t) => {
    const db = new AsyncSqlo(':memory:');
    t.after(() => db.close());
    await db.exec('CREATE TABLE notes (body TEXT)');
    await db.transaction(async (tx) => {
      const began = deferred();
      const release = deferred();
      const rollingBack = tx.transaction(async (inner) => {
        await inner.run('INSERT INTO notes VALUES (?)', 'should roll back');
        began.resolve();
        await release.promise;
        throw new Error('abort inner');
      });
      const rolledBack = assert.rejects(rollingBack, /abort inner/);

      await began.promise;
      try {
        await assert.rejects(db.transaction(async () => {}), /nested scope is active/);
        await assert.rejects(tx.run('INSERT INTO notes VALUES (?)', 'ancestor write'), /nested scope is active/);
        await assert.rejects(db.get('SELECT 1'), /nested scope is active/);
        await assert.rejects(db.migrate([{ name: 'overlap', up: 'SELECT 1' }]), /nested scope is active/);
      } finally {
        release.resolve();
        await rolledBack;
      }
      await db.transaction(async (inner) => {
        await inner.transaction(async () => {
          await db.run('INSERT INTO notes VALUES (?)', 'deep, then committed');
        });
      });
    });
    assert.deepEqual(await db.all('SELECT body FROM notes'), [{ body: 'deep, then committed' }]);
  });

  it('drains a detached savepoint, rolls back the outer transaction, and expires its implicit context', async (t) => {
    const db = new AsyncSqlo(':memory:');
    t.after(() => db.close());
    await db.exec('CREATE TABLE notes (body TEXT)');
    const release = deferred();
    const childDone = deferred();
    const late = deferred();
    let deferredWrite!: Promise<unknown>;
    try {
      await assert.rejects(db.transaction(async (tx) => {
        deferredWrite = late.promise.then(() => db.run('INSERT INTO notes VALUES (?)', 'stale callback write'));
        const nested = tx.transaction(async (inner) => {
          await inner.run('INSERT INTO notes VALUES (?)', 'detached');
          await release.promise;
          childDone.resolve();
        });
        void nested.catch(childDone.reject);
        setImmediate(release.resolve);
      }), /ended before its nested scope/);
      await childDone.promise;
    } finally {
      if (deferredWrite) {
        const checked = assert.rejects(deferredWrite, /scope has ended/);
        late.resolve();
        await checked;
      }
    }
    await db.transaction(async (tx) => { await tx.run('INSERT INTO notes VALUES (?)', 'fresh'); });
    assert.deepEqual(await db.all('SELECT body FROM notes'), [{ body: 'fresh' }]);
  });

  it('returns the same close promise and waits for the queued transaction', async (t) => {
    const db = new AsyncSqlo(':memory:');
    t.after(() => db.close());
    const began = deferred();
    const release = deferred();
    const work = db.transaction(async (tx) => {
      began.resolve();
      await release.promise;
      await tx.get('SELECT 1');
    });
    await began.promise;
    const close = db.close();
    const rejected = assert.rejects(db.run('SELECT 1'), /closing or closed/);
    let finished = false;
    void close.then(() => { finished = true; });
    try {
      assert.equal(db.close(), close);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(finished, false);
    } finally {
      release.resolve();
      await work;
      await close;
      await rejected;
    }
    assert.equal(db.close(), close);
    assert.equal(db.isOpen, false);
  });
});
