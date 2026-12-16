import assert from 'node:assert/strict';
import { test } from 'node:test';

// What the module reads at load (the settings) finds an empty storage.
Object.assign(globalThis, {
  localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
});

const storage = (entries: Record<string, string>) => {
  const kept = new Map(Object.entries(entries));
  return {
    kept,
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => {
      kept.set(key, value);
    },
    removeItem: (key: string) => {
      kept.delete(key);
    },
  };
};

test('a removed account leaves none of its closed sections, nor the mark that they were merged', async () => {
  const { takeAccountStorage } = await import('./accountStorage');
  const account = '@gone:example.org';
  const other = '@stays:example.org';
  const store = storage({
    [`closedNavCategories${account}`]: '["home|pinned"]',
    [`closedNavCategoriesMerged${account}`]: 'true',
    [`closedNavCategories${other}`]: '[]',
    [`closedNavCategoriesMerged${other}`]: 'true',
  });
  const putBack = takeAccountStorage(account, store);
  assert.deepEqual(
    [...store.kept.keys()].filter((key) => key.includes(account)),
    []
  );
  assert.equal(store.kept.size, 2);
  // A removal that fails puts both back.
  putBack();
  assert.equal(store.getItem(`closedNavCategoriesMerged${account}`), 'true');
});

test("a removed account leaves no spaces pinned on the rail, and the others' stay", async () => {
  const { takeAccountStorage, readAccountStorage, dropAccountStorage } = await import(
    './accountStorage'
  );
  const account = '@gone:example.org';
  const other = '@stays:example.org';
  const store = storage({
    [`railPinnedSpaces${account}`]: '["!garden:example.org"]',
    [`railPinnedSpaces${other}`]: '["!harbor:example.org"]',
  });
  const putBack = takeAccountStorage(account, store);
  assert.equal(store.getItem(`railPinnedSpaces${account}`), null);
  assert.equal(store.getItem(`railPinnedSpaces${other}`), '["!harbor:example.org"]');
  putBack();
  assert.equal(store.getItem(`railPinnedSpaces${account}`), '["!garden:example.org"]');
  // The removal the backend finishes later drops it too.
  dropAccountStorage(account, readAccountStorage(account, store), store);
  assert.equal(store.getItem(`railPinnedSpaces${account}`), null);
  assert.equal(store.getItem(`railPinnedSpaces${other}`), '["!harbor:example.org"]');
});
