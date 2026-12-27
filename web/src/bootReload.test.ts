import test from 'node:test';
import assert from 'node:assert/strict';
import { appLoaded, nextReload } from './bootReload';
import { asStorage, BackendStorage, installPageStorage } from './backend/pageStorage';

/** A page anew, in a browser whose storage is `storage`, or that keeps nothing. */
const loaded = async (storage?: Storage): Promise<void> => {
  const blocked = {
    configurable: true,
    get: (): Storage => {
      if (storage) return storage;
      throw new Error('The operation is insecure.');
    },
  };
  const page = Object.defineProperties({}, { localStorage: blocked, sessionStorage: blocked });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: page });
  await installPageStorage();
};

test('a page whose app does not load is loaded again some times, with pauses', async (t) => {
  t.after(() => Reflect.deleteProperty(globalThis, 'window'));
  const storage = asStorage(new BackendStorage([], async () => undefined));
  const pauses = [];
  for (let load = 0; load < 7; load += 1) {
    // eslint-disable-next-line no-await-in-loop
    await loaded(storage);
    pauses.push(nextReload());
  }
  assert.deepEqual(pauses, [0, 1_000, 3_000, 10_000, 30_000, undefined, undefined]);
  await loaded(storage);
  appLoaded();
  assert.equal(nextReload(), 0);
});

test('a page whose browser keeps nothing for it is not loaded again', async (t) => {
  t.after(() => Reflect.deleteProperty(globalThis, 'window'));
  await loaded();
  assert.equal(window.sessionStorage.getItem('anything'), null);
  assert.equal(nextReload(), undefined);
  await loaded();
  assert.equal(nextReload(), undefined);
});
