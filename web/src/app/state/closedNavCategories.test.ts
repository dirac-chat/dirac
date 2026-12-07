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

test('sections closed in Direct Messages stay closed in Home', (t) => {
  withStorage(t, {
    'closedNavCategories@riley:example.org': JSON.stringify([
      'direct|pinned',
      'direct|muted',
      'direct|threads',
      'direct|direct',
      'home|room',
    ]),
  });
  const closed = createStore().get(makeClosedNavCategoriesAtom('@riley:example.org'));
  assert.deepEqual(
    [...closed].sort(),
    ['direct|direct', 'home|muted', 'home|pinned', 'home|room', 'home|threads'].sort()
  );
});

test('sections closed in Home stay as they were', (t) => {
  withStorage(t, {
    'closedNavCategories@riley:example.org': JSON.stringify(['home|pinned', 'direct|pinned']),
  });
  const closed = createStore().get(makeClosedNavCategoriesAtom('@riley:example.org'));
  assert.deepEqual([...closed], ['home|pinned']);
});
