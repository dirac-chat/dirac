import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';

const globals = globalThis as unknown as Record<string, unknown>;
globals.window = globalThis;
const listeners = new Set<(event: unknown) => void>();
globals.addEventListener = (type: string, listen: (event: unknown) => void) => {
  if (type === 'storage') listeners.add(listen);
};

const COUNT = 'dirac.storage.count';

/**
 * A page's storage with what is on disk: each run of the app is a class of
 * its own, as each start has a prototype nothing has changed yet.
 */
const run = (disk: Record<string, string>): Storage => {
  class Stored {
    getItem(key: string) {
      return Object.prototype.hasOwnProperty.call(this, key)
        ? (this as unknown as Record<string, string>)[key]
        : null;
    }

    setItem(key: string, value: string) {
      (this as unknown as Record<string, string>)[key] = String(value);
    }

    removeItem(key: string) {
      delete (this as unknown as Record<string, string>)[key];
    }

    clear() {
      Object.keys(this).forEach((key) => this.removeItem(key));
    }
  }
  return Object.assign(new Stored(), disk) as unknown as Storage;
};
const held = (storage: Storage): Record<string, string> => {
  const values = { ...storage } as Record<string, string>;
  delete values[COUNT];
  return values;
};
const onDisk = (storage: Storage) => ({ ...storage } as Record<string, string>);

/** The count the copy has, once it holds something. */
const copied = async () => {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('dirac-storage-copy');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const count = await new Promise((resolve, reject) => {
    const request = db.transaction('counts').objectStore('counts').get(COUNT);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  db.close();
  return count;
};
/**
 * Until every change of `storage` so far is in the copy. Changes go there one
 * write after another, and a busy machine takes its time over each.
 */
const settled = async (storage: Storage) => {
  // eslint-disable-next-line no-await-in-loop
  while ((await copied()) !== Number(storage.getItem(COUNT))) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 1);
    });
  }
};
const emptied = async (storage: Storage) => {
  await settled(storage);
  await new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase('dirac-storage-copy');
    request.onsuccess = resolve;
    request.onerror = reject;
  });
};

test('a start puts back what the WebView had not written when the app ended', async () => {
  const { copyStorage } = await import('./storageCopy');
  const first = run({ settings: '{"a":1}', old: 'kept since before', gone: 'soon' });
  assert.equal(await copyStorage(first), false);
  first.setItem('settings', '{"a":2}');
  await settled(first);
  const disk = onDisk(first);
  first.setItem('settings', '{"a":3}');
  first.setItem('draft', 'half a sentence');
  first.removeItem('gone');
  await settled(first);

  const second = run(disk);
  assert.equal(await copyStorage(second), true);
  const expected = { settings: '{"a":3}', old: 'kept since before', draft: 'half a sentence' };
  assert.deepEqual(held(second), expected);

  // The reload after it finds both the same, and changes go on from there.
  const reloaded = run(onDisk(second));
  assert.equal(await copyStorage(reloaded), false);
  assert.deepEqual(held(reloaded), expected);
  const before = onDisk(reloaded);
  reloaded.setItem('draft', 'a whole sentence');
  await settled(reloaded);
  const third = run(before);
  assert.equal(await copyStorage(third), true);
  assert.equal(third.getItem('draft'), 'a whole sentence');
  await emptied(third);
});

test('what the WebView wrote and the copy missed stays', async () => {
  const { copyStorage } = await import('./storageCopy');
  const first = run({});
  await copyStorage(first);
  first.setItem('settings', 'copied');
  await settled(first);
  const disk: Record<string, string> = { ...onDisk(first), settings: 'newer' };
  disk[COUNT] = String(Number(disk[COUNT]) + 1);

  const second = run(disk);
  assert.equal(await copyStorage(second), false);
  assert.equal(second.getItem('settings'), 'newer');
  await settled(second);
  // And the copy has it from then on.
  const third = run({});
  assert.equal(await copyStorage(third), true);
  assert.equal(third.getItem('settings'), 'newer');
  await emptied(third);
});

test('changes made before the copy was read are kept, or give way to the copy', async () => {
  const { copyStorage } = await import('./storageCopy');
  const first = run({ a: '1' });
  const checked = copyStorage(first);
  first.setItem('b', '2');
  assert.equal(await checked, false);
  await settled(first);

  // Lost with everything else: what a start writes for want of it goes.
  const second = run({});
  const restored = copyStorage(second);
  second.setItem('a', 'a default');
  assert.equal(await restored, true);
  assert.deepEqual(held(second), { a: '1', b: '2' });
  await emptied(second);
});

test('clearing the storage clears the copy', async () => {
  const { copyStorage } = await import('./storageCopy');
  const first = run({ secret: 'a draft' });
  await copyStorage(first);
  await settled(first);
  const disk = onDisk(first);
  first.clear();
  first.setItem('ended', 'a sign-in');
  await settled(first);
  const second = run(disk);
  assert.equal(await copyStorage(second), true);
  assert.deepEqual(held(second), { ended: 'a sign-in' });
  await emptied(second);
});

test('a change another frame made is copied', async () => {
  const { copyStorage } = await import('./storageCopy');
  listeners.clear();
  const first = run({});
  await copyStorage(first);
  await settled(first);
  const disk = onDisk(first);
  Object.assign(first, { call: 'the microphone' });
  listeners.forEach((listen) => listen({ storageArea: first, key: 'call' }));
  await settled(first);
  const second = run(disk);
  assert.equal(await copyStorage(second), true);
  assert.equal(second.getItem('call'), 'the microphone');
  await emptied(second);
});

test('the app starts without the copy when it takes too long, and replaces it', async () => {
  const { copyStorage } = await import('./storageCopy');
  const first = run({ a: 'copied' });
  await copyStorage(first);
  first.setItem('a', 'copied later');
  await settled(first);

  // Something else holds the copy for a while.
  const db = await new Promise<IDBDatabase>((resolve) => {
    const request = indexedDB.open('dirac-storage-copy');
    request.onsuccess = () => resolve(request.result);
  });
  const until = Date.now() + 10;
  const values = db.transaction(['values', 'counts'], 'readwrite').objectStore('values');
  const hold = () => {
    if (Date.now() < until) values.get('a').onsuccess = hold;
    else db.close();
  };
  hold();

  const slow = run({ a: 'on disk' });
  assert.equal(await copyStorage(slow, 0), false);
  slow.setItem('b', 'while it runs');
  await settled(slow);
  assert.deepEqual(held(slow), { a: 'on disk', b: 'while it runs' });
  const next = run({});
  assert.equal(await copyStorage(next), true);
  assert.deepEqual(held(next), { a: 'on disk', b: 'while it runs' });
  await emptied(next);
});
