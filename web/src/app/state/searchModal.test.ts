import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from 'jotai';
import { searchModalAtom } from './searchModal';

test('the room search starts closed, and is open for all who read it or for none', () => {
  const store = createStore();
  assert.equal(store.get(searchModalAtom), false);
  const seen: boolean[] = [];
  store.sub(searchModalAtom, () => seen.push(store.get(searchModalAtom)));
  store.set(searchModalAtom, true);
  // Opened again while it is open: nothing changes for a reader.
  store.set(searchModalAtom, true);
  store.set(searchModalAtom, false);
  assert.deepEqual(seen, [true, false]);
  // It is kept nowhere: another page starts closed.
  assert.equal(createStore().get(searchModalAtom), false);
});
