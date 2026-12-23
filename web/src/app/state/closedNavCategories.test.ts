import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from 'jotai';
import { makeClosedNavCategoriesAtom } from './closedNavCategories';

const withStorage = (t: TestContext, items: Record<string, string>) => {
  const store = new Map(Object.entries(items));
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    },
  });
  t.after(() => Reflect.deleteProperty(globalThis, 'localStorage'));
  return store;
};

test('a merged section starts closed only where both lists had it closed', (t) => {
  const storage = withStorage(t, {
    'closedNavCategories@riley:example.org': JSON.stringify([
      'direct|pinned',
      'home|pinned',
      'direct|muted',
      'home|threads',
      'direct|direct',
      'home|room',
    ]),
  });
  const closed = createStore().get(makeClosedNavCategoriesAtom('@riley:example.org'));
  assert.deepEqual([...closed].sort(), ['direct|direct', 'home|pinned', 'home|room'].sort());
  // Taken over once: what it is now is what is kept.
  assert.deepEqual(
    JSON.parse(storage.get('closedNavCategories@riley:example.org') ?? '[]').sort(),
    ['direct|direct', 'home|pinned', 'home|room'].sort()
  );
  assert.equal(storage.get('closedNavCategoriesMerged@riley:example.org'), 'true');
});

test('a list written since the merge is read as it is', (t) => {
  withStorage(t, {
    'closedNavCategories@riley:example.org': JSON.stringify(['home|pinned', 'home|muted']),
    'closedNavCategoriesMerged@riley:example.org': 'true',
  });
  const closed = createStore().get(makeClosedNavCategoriesAtom('@riley:example.org'));
  assert.deepEqual([...closed].sort(), ['home|muted', 'home|pinned']);
});

test('an empty storage stays empty when the closed sections are read', (t) => {
  const storage = withStorage(t, {});
  const closed = createStore().get(makeClosedNavCategoriesAtom('@riley:example.org'));
  assert.deepEqual(closed, new Set());
  assert.equal(storage.size, 0);
  // So a storage that is full does not stop them from being read either.
  localStorage.setItem = () => {
    throw new Error('the storage is full');
  };
  assert.deepEqual(createStore().get(makeClosedNavCategoriesAtom('@riley:example.org')), new Set());
});

test('closing a section after the merge is kept as it is', (t) => {
  const storage = withStorage(t, {});
  const store = createStore();
  const closedAtom = makeClosedNavCategoriesAtom('@riley:example.org');
  store.set(closedAtom, { type: 'PUT', categoryId: 'home|pinned' });
  const again = createStore().get(makeClosedNavCategoriesAtom('@riley:example.org'));
  assert.deepEqual([...again], ['home|pinned']);
  assert.equal(storage.get('closedNavCategoriesMerged@riley:example.org'), 'true');
});
