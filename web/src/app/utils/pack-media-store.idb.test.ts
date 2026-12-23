// fake-indexeddb/auto installs a global IndexedDB implementation before
// anything else in this file runs, so the module under test's real
// `indexedDB.open`/transaction/cursor code paths execute against it — this
// file complements pack-media-store.test.ts, which only exercises the pure
// decision logic and the "IndexedDB unavailable" degradation path (there is
// no `indexedDB` global at all in that file's environment).
import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';

type PackMediaStoreModule = typeof import('./pack-media-store');

// Same cache-busting-import approach as media-cache.test.ts, so each test
// gets a fresh module instance (fresh dbPromise/mutex state). The underlying
// fake-indexeddb database itself is a real global, though, and persists
// across those fresh imports — so every fresh module clears it immediately,
// keeping tests isolated from each other regardless of import order.
let moduleCase = 0;
async function loadFresh(): Promise<PackMediaStoreModule> {
  moduleCase += 1;
  const mod: PackMediaStoreModule = await import(`./pack-media-store.ts?idbcase=${moduleCase}`);
  await mod.clearPackMediaStore();
  return mod;
}

function makeBlob(bytes: number, tag = 'x'): Blob {
  return new Blob([tag.repeat(bytes)]);
}

test('removing an invalid representation keeps unrelated persisted media', async () => {
  const { putPackMedia, getPackMedia, removePackMedia } = await loadFresh();
  await putPackMedia('invalid', makeBlob(6));
  await putPackMedia('valid', makeBlob(10));
  await removePackMedia('invalid');
  await removePackMedia('missing');
  assert.equal(await getPackMedia('invalid'), undefined);
  assert.equal((await getPackMedia('valid'))?.size, 10);
});

test('put then get round-trips a blob through the real store', async () => {
  const { putPackMedia, getPackMedia } = await loadFresh();
  const blob = makeBlob(10, 'a');
  await putPackMedia('mxc://server/1', blob);

  const result = await getPackMedia('mxc://server/1');
  assert.notEqual(result, undefined);
  assert.equal(result?.size, blob.size);
});

test('a miss resolves undefined instead of throwing', async () => {
  const { getPackMedia } = await loadFresh();
  assert.equal(await getPackMedia('mxc://server/missing'), undefined);
});

test('an oversized blob is never written, so a later get still misses', async () => {
  const { putPackMedia, getPackMedia, MAX_ENTRY_BYTES } = await loadFresh();
  const oversized = makeBlob(MAX_ENTRY_BYTES + 1);
  await putPackMedia('mxc://server/big', oversized);
  assert.equal(await getPackMedia('mxc://server/big'), undefined);
});

test('budget eviction removes the oldest entries first with the real store', async () => {
  const { putPackMedia, getPackMedia, MAX_ENTRY_BYTES, MAX_TOTAL_BYTES } = await loadFresh();

  // Entries just under the per-entry cap, enough of them to push the store
  // past the total budget by a couple of entries' worth.
  const entryBytes = MAX_ENTRY_BYTES - 1024;
  const entryCount = Math.ceil(MAX_TOTAL_BYTES / entryBytes) + 2;

  // eslint-disable-next-line no-restricted-syntax
  for (let i = 0; i < entryCount; i += 1) {
    // Sequential on purpose: this test is about eviction order, not
    // concurrency (see the dedicated concurrency test below).
    // eslint-disable-next-line no-await-in-loop
    await putPackMedia(`mxc://server/evict-${i}`, makeBlob(entryBytes));
  }

  // The earliest-written entries were the least-recently-used and should
  // have been evicted; the most recently written ones survive.
  assert.equal(await getPackMedia('mxc://server/evict-0'), undefined);
  assert.equal(await getPackMedia('mxc://server/evict-1'), undefined);
  assert.notEqual(await getPackMedia(`mxc://server/evict-${entryCount - 1}`), undefined);
});

test('budget eviction spends unreferenced media before referenced pack media', async () => {
  const { putPackMedia, getPackMedia, MAX_ENTRY_BYTES, MAX_TOTAL_BYTES } = await loadFresh();
  const entryBytes = MAX_ENTRY_BYTES;
  const capacity = Math.floor(MAX_TOTAL_BYTES / entryBytes);
  // The oldest entries are referenced pack media; a flood of newer unreferenced
  // media must displace only itself.
  await putPackMedia('mxc://server/pack-0', makeBlob(entryBytes));
  await putPackMedia('mxc://server/pack-1', makeBlob(entryBytes));
  for (let i = 0; i < capacity + 2; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await putPackMedia(`mxc://server/flood-${i}`, makeBlob(entryBytes), true);
  }
  assert.notEqual(await getPackMedia('mxc://server/pack-0'), undefined);
  assert.notEqual(await getPackMedia('mxc://server/pack-1'), undefined);
  assert.equal(await getPackMedia('mxc://server/flood-0'), undefined);
  assert.notEqual(await getPackMedia(`mxc://server/flood-${capacity + 1}`), undefined);
  // An unreferenced rewrite of a referenced entry must not demote it.
  await putPackMedia('mxc://server/pack-0', makeBlob(entryBytes), true);
  for (let i = 0; i < 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await putPackMedia(`mxc://server/flood-late-${i}`, makeBlob(entryBytes), true);
  }
  assert.notEqual(await getPackMedia('mxc://server/pack-0'), undefined);
});

test('concurrent puts (20 at once) all land and none evicts a fresh entry', async () => {
  // This is the scenario the mutex fix targets directly: the emoji board
  // fires one putPackMedia call per intersecting item, all around the same
  // time. Without serializing the read-decide-write cycle, some of these 20
  // could race each other's byte-total accounting and wrongly evict a
  // sibling that was just written.
  const { putPackMedia, getPackMedia } = await loadFresh();
  const keys = Array.from({ length: 20 }, (_, i) => `mxc://server/concurrent-${i}`);

  await Promise.all(keys.map((key) => putPackMedia(key, makeBlob(1024, key))));

  const results = await Promise.all(keys.map((key) => getPackMedia(key)));
  results.forEach((blob, i) => {
    assert.notEqual(blob, undefined, `expected ${keys[i]} to have survived`);
  });
});

test('sweepPackMedia deletes unreferenced entries and keeps referenced ones with the real store', async () => {
  const { putPackMedia, getPackMedia, sweepPackMedia } = await loadFresh();
  await putPackMedia('mxc://server/keep', makeBlob(10));
  await putPackMedia('mxc://server/drop', makeBlob(10));

  // minAgeMs: 0 disables the age floor so this integration test isolates
  // the referenced-vs-unreferenced wiring against the real store; the age
  // floor itself is exhaustively covered by the pure computeSweepDeletions
  // fixtures in pack-media-store.test.ts (it needs synthetic `now`/`lastUsed`
  // values that don't require real elapsed time).
  await sweepPackMedia(new Set(['mxc://server/keep']), Date.now(), 0);

  assert.notEqual(await getPackMedia('mxc://server/keep'), undefined);
  assert.equal(await getPackMedia('mxc://server/drop'), undefined);
});

test('sweepPackMedia is a no-op against the real store when the reference set is empty', async () => {
  const { putPackMedia, getPackMedia, sweepPackMedia } = await loadFresh();
  await putPackMedia('mxc://server/survivor', makeBlob(10));

  await sweepPackMedia(new Set(), Date.now(), 0);

  assert.notEqual(await getPackMedia('mxc://server/survivor'), undefined);
});

test('clearPackMediaStore removes every entry from the real store', async () => {
  const { putPackMedia, getPackMedia, clearPackMediaStore } = await loadFresh();
  await putPackMedia('mxc://server/a', makeBlob(10));
  await putPackMedia('mxc://server/b', makeBlob(10));

  await clearPackMediaStore();

  assert.equal(await getPackMedia('mxc://server/a'), undefined);
  assert.equal(await getPackMedia('mxc://server/b'), undefined);
});

test('v1 migration retains blobs and ordinary batched writes do not scan blob records', async () => {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase('dirac-pack-media');
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('dirac-pack-media', 1);
    request.onupgradeneeded = () => {
      const media = request.result.createObjectStore('media');
      media.createIndex('lastUsed', 'lastUsed');
      media.put({ blob: makeBlob(64), bytes: 64, lastUsed: 1 }, 'legacy');
    };
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  });
  moduleCase += 1;
  const mod: PackMediaStoreModule = await import(`./pack-media-store.ts?idbcase=${moduleCase}`);
  assert.equal((await mod.getPackMedia('legacy'))?.size, 64);
  const original = IDBObjectStore.prototype.openCursor;
  let scans = 0;
  IDBObjectStore.prototype.openCursor = function openCursor(...args) {
    if (this.name === 'media') scans += 1;
    return original.apply(this, args);
  };
  try {
    // 200 entries still span multiple 64-entry batches without burning 8,000 IDB writes.
    await Promise.all(
      Array.from({ length: 200 }, (_, i) => mod.putPackMedia(`batch-${i}`, makeBlob(10)))
    );
    assert.equal(scans, 0);
    assert.equal((await mod.getPackMedia('batch-199'))?.size, 10);
    const db = await new Promise<IDBDatabase>((resolve) => {
      const request = indexedDB.open('dirac-pack-media');
      request.onsuccess = () => resolve(request.result);
    });
    const bytes = await new Promise<number>((resolve) => {
      const request = db.transaction('accounting').objectStore('accounting').get('bytes');
      request.onsuccess = () => resolve(request.result);
    });
    db.close();
    assert.equal(bytes, 2064);
  } finally {
    IDBObjectStore.prototype.openCursor = original;
  }
});

test('clear discards pending batches and delayed writes cannot resurrect entries', async () => {
  const mod = await loadFresh();
  const writes = Array.from({ length: 65 }, (_, i) =>
    mod.putPackMedia(`pending-${i}`, makeBlob(10))
  );
  await mod.clearPackMediaStore();
  await Promise.all(writes);
  assert.equal(await mod.getPackMedia('pending-64'), undefined);
  await mod.putPackMedia('new-session', makeBlob(5));
  assert.equal((await mod.getPackMedia('new-session'))?.size, 5);
});

test('independent tabs update byte accounting atomically', async () => {
  const first = await loadFresh();
  moduleCase += 1;
  const second: PackMediaStoreModule = await import(`./pack-media-store.ts?idbcase=${moduleCase}`);
  await Promise.all([
    ...Array.from({ length: 40 }, (_, i) => first.putPackMedia(`first-${i}`, makeBlob(100))),
    ...Array.from({ length: 40 }, (_, i) => second.putPackMedia(`second-${i}`, makeBlob(100))),
  ]);
  await Promise.all([
    first.putPackMedia('replace', makeBlob(20)),
    second.putPackMedia('replace', makeBlob(30)),
  ]);
  await second.removePackMedia('first-0');
  const db = await new Promise<IDBDatabase>((resolve) => {
    const request = indexedDB.open('dirac-pack-media');
    request.onsuccess = () => resolve(request.result);
  });
  const totals = await new Promise<{ bytes: number; records: number }>((resolve) => {
    const tx = db.transaction(['accounting', 'metadata']);
    let bytes = 0;
    let records = 0;
    tx.objectStore('accounting').get('bytes').onsuccess = (event) => {
      bytes = (event.target as IDBRequest).result;
    };
    const scan = tx.objectStore('metadata').openCursor();
    scan.onsuccess = () => {
      if (scan.result) {
        records += scan.result.value.bytes;
        scan.result.continue();
      }
    };
    tx.oncomplete = () => resolve({ bytes, records });
  });
  db.close();
  assert.equal(totals.bytes, totals.records);
  assert.ok(totals.bytes === 7920 || totals.bytes === 7930);
});

// A private window of WebKit keeps no files, and stops the whole database when
// one is refused after another change of the same transaction.
test('an image is written before anything else', async () => {
  const mod = await loadFresh();
  const original = IDBObjectStore.prototype.put;
  const stores: string[] = [];
  IDBObjectStore.prototype.put = function watched(this: IDBObjectStore, value, key) {
    stores.push(this.name);
    return original.call(this, value, key);
  };
  try {
    assert.equal(await mod.putPackMedia('ordered', makeBlob(10)), true);
  } finally {
    IDBObjectStore.prototype.put = original;
  }
  assert.deepEqual(stores, ['media', 'metadata', 'accounting']);
});

test('a transaction that never says it ended is given up on', async () => {
  const mod = await loadFresh();
  const original = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function silent(this: IDBDatabase, ...args) {
    const tx = original.apply(this, args);
    ['oncomplete', 'onabort'].forEach((name) =>
      Object.defineProperty(tx, name, { set: () => undefined })
    );
    return tx;
  };
  try {
    assert.equal(await mod.putPackMedia('unanswered', makeBlob(10)), false);
  } finally {
    IDBDatabase.prototype.transaction = original;
  }
});

// WebKit still answers what was asked in a transaction that was aborted.
test('nothing more is asked in a transaction that was aborted', async () => {
  const mod = await loadFresh();
  assert.equal(await mod.putPackMedia('late', makeBlob(10)), true);
  const { abort } = IDBTransaction.prototype;
  const { get } = IDBObjectStore.prototype;
  let aborts = 0;
  const asked: string[] = [];
  let first!: () => void;
  const reading = new Promise<void>((resolve) => {
    first = resolve;
  });
  IDBTransaction.prototype.abort = () => {
    aborts += 1;
  };
  IDBObjectStore.prototype.get = function watched(this: IDBObjectStore, key) {
    asked.push(this.name);
    first();
    return get.call(this, key);
  };
  try {
    const read = mod.getPackMedia('late');
    await reading;
    const cleared = mod.clearPackMediaStore();
    assert.equal(await read, undefined);
    await cleared;
  } finally {
    IDBTransaction.prototype.abort = abort;
    IDBObjectStore.prototype.get = get;
  }
  assert.equal(aborts, 1);
  assert.deepEqual(asked, ['media']);
});

// WebKit keeps no files in a private window: writing the first one fails, and
// what was asked for the others is still answered.
test('nothing more is written once a write has failed', async () => {
  const mod = await loadFresh();
  const { put } = IDBObjectStore.prototype;
  const written: string[] = [];
  IDBObjectStore.prototype.put = function failing(this: IDBObjectStore, value, key) {
    written.push(this.name);
    const request = put.call(this, value, key);
    if (this.name === 'media') this.transaction.onerror?.(new Event('error'));
    return request;
  };
  try {
    await Promise.all(['one', 'two', 'three'].map((key) => mod.putPackMedia(key, makeBlob(10))));
  } finally {
    IDBObjectStore.prototype.put = put;
  }
  assert.equal(written.filter((name) => name === 'media').length, 1);
});
