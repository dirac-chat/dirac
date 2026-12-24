import test from 'node:test';
import assert from 'node:assert/strict';
import { appLoaded, mayReloadOnce } from './bootReload';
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

test('a page whose app does not load is loaded again once', async (t) => {
  t.after(() => Reflect.deleteProperty(globalThis, 'window'));
  const storage = asStorage(new BackendStorage([], async () => undefined));
  await loaded(storage);
  assert.equal(mayReloadOnce(), true);
  await loaded(storage);
  assert.equal(mayReloadOnce(), false);
  await loaded(storage);
  appLoaded();
  assert.equal(mayReloadOnce(), true);
});

test('a page whose browser keeps nothing for it is not loaded again', async (t) => {
  t.after(() => Reflect.deleteProperty(globalThis, 'window'));
  await loaded();
  assert.equal(window.sessionStorage.getItem('anything'), null);
  assert.equal(mayReloadOnce(), false);
  await loaded();
  assert.equal(mayReloadOnce(), false);
});
