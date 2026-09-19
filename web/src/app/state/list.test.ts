import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from 'jotai';
import { createListAtom } from './list';
import { reorderIndex } from '../components/upload-card/reorder';

const listOf = (...items: string[]) => {
  const store = createStore();
  const listAtom = createListAtom<string>();
  store.set(listAtom, { type: 'PUT', item: items });
  return { store, listAtom };
};

test('MOVE moves an item to the given index of the resulting list', () => {
  const { store, listAtom } = listOf('a', 'b', 'c', 'd');
  store.set(listAtom, { type: 'MOVE', match: (i) => i === 'a', index: 2 });
  assert.deepEqual(store.get(listAtom), ['b', 'c', 'a', 'd']);
  store.set(listAtom, { type: 'MOVE', match: (i) => i === 'd', index: 0 });
  assert.deepEqual(store.get(listAtom), ['d', 'b', 'c', 'a']);
});

test('MOVE clamps out-of-range indexes and ignores unknown items', () => {
  const { store, listAtom } = listOf('a', 'b', 'c');
  store.set(listAtom, { type: 'MOVE', match: (i) => i === 'a', index: 99 });
  assert.deepEqual(store.get(listAtom), ['b', 'c', 'a']);
  store.set(listAtom, { type: 'MOVE', match: (i) => i === 'c', index: -5 });
  assert.deepEqual(store.get(listAtom), ['c', 'b', 'a']);
  const before = store.get(listAtom);
  store.set(listAtom, { type: 'MOVE', match: (i) => i === 'zzz', index: 0 });
  assert.equal(store.get(listAtom), before);
});

test('reorderIndex maps a drop edge to the MOVE index', () => {
  // Drag the first item onto the bottom edge of the third: it should end last.
  assert.equal(reorderIndex(0, 2, 'bottom'), 2);
  // Drag the first item onto the top edge of the third: it lands between b and c.
  assert.equal(reorderIndex(0, 2, 'top'), 1);
  // Drag the last item onto the top edge of the first: it becomes first.
  assert.equal(reorderIndex(3, 0, 'top'), 0);
  // Drag the last item onto the bottom edge of the first: second place.
  assert.equal(reorderIndex(3, 0, 'bottom'), 1);
  // Dropping on your own edges changes nothing.
  assert.equal(reorderIndex(1, 1, 'top'), 1);
  assert.equal(reorderIndex(1, 1, 'bottom'), 1);
});

test('MOVE + reorderIndex round-trip matches the visual drop', () => {
  const { store, listAtom } = listOf('a', 'b', 'c', 'd');
  // Drop 'd' on the bottom edge of 'a'.
  store.set(listAtom, {
    type: 'MOVE',
    match: (i) => i === 'd',
    index: reorderIndex(3, 0, 'bottom'),
  });
  assert.deepEqual(store.get(listAtom), ['a', 'd', 'b', 'c']);
  // Drop 'a' on the top edge of 'c' (now at index 3).
  store.set(listAtom, { type: 'MOVE', match: (i) => i === 'a', index: reorderIndex(0, 3, 'top') });
  assert.deepEqual(store.get(listAtom), ['d', 'b', 'a', 'c']);
});
