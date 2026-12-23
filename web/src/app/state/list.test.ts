import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from 'jotai';
import { atomFamily } from 'jotai-family';
import { ListAction, TListAtom, createListAtom } from './list';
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
  // Before the start is the start, not a place counted from the end.
  store.set(listAtom, { type: 'MOVE', match: (i) => i === 'a', index: -1 });
  assert.deepEqual(store.get(listAtom), ['a', 'c', 'b']);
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

test('a list starts empty and takes one item or several, in order, at its end', () => {
  const store = createStore();
  const listAtom = createListAtom<string>();
  assert.deepEqual(store.get(listAtom), []);
  store.set(listAtom, { type: 'PUT', item: 'a' });
  store.set(listAtom, { type: 'PUT', item: ['b', 'c'] });
  store.set(listAtom, { type: 'PUT', item: [] });
  store.set(listAtom, { type: 'PUT', item: 'd' });
  assert.deepEqual(store.get(listAtom), ['a', 'b', 'c', 'd']);
});

test('DELETE takes out one item or several, and leaves the rest in order', () => {
  const { store, listAtom } = listOf('a', 'b', 'c', 'd', 'e');
  store.set(listAtom, { type: 'DELETE', item: 'c' });
  assert.deepEqual(store.get(listAtom), ['a', 'b', 'd', 'e']);
  store.set(listAtom, { type: 'DELETE', item: ['e', 'a', 'zzz'] });
  assert.deepEqual(store.get(listAtom), ['b', 'd']);
  store.set(listAtom, { type: 'DELETE', item: [] });
  assert.deepEqual(store.get(listAtom), ['b', 'd']);
  // As a draft is emptied: with the very list it holds.
  store.set(listAtom, { type: 'DELETE', item: store.get(listAtom) });
  assert.deepEqual(store.get(listAtom), []);
});

type File = { id: string; done?: boolean };

test('items are told apart by what they are, not by what they hold', () => {
  const store = createStore();
  const listAtom = createListAtom<File>();
  const [one, twin, last]: File[] = [{ id: 'a' }, { id: 'a' }, { id: 'b' }];
  store.set(listAtom, { type: 'PUT', item: [one, twin, last] });
  store.set(listAtom, { type: 'DELETE', item: { id: 'b' } });
  assert.equal(store.get(listAtom).length, 3, 'an equal item is not the same one');
  store.set(listAtom, { type: 'DELETE', item: one });
  assert.equal(store.get(listAtom)[0], twin);
  assert.equal(store.get(listAtom)[1], last);
});

test("REPLACE puts the new item in the old one's place, and only there", () => {
  const store = createStore();
  const listAtom = createListAtom<File>();
  const [a, b, c]: File[] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  store.set(listAtom, { type: 'PUT', item: [a, b, c] });
  const done = { id: 'b', done: true };
  store.set(listAtom, { type: 'REPLACE', item: b, replacement: done });
  const items = store.get(listAtom);
  assert.equal(items.length, 3);
  assert.equal(items[0], a);
  assert.equal(items[1], done);
  assert.equal(items[2], c);
  // Work that ends after its item was taken out or replaced adds nothing.
  store.set(listAtom, { type: 'REPLACE', item: b, replacement: { id: 'late' } });
  assert.deepEqual(store.get(listAtom), [a, done, c]);
});

test('MOVE finds an item that was replaced since the drag began', () => {
  const store = createStore();
  const listAtom = createListAtom<File>();
  const [a, b]: File[] = [{ id: 'a' }, { id: 'b' }];
  store.set(listAtom, { type: 'PUT', item: [a, b] });
  const done = { id: 'a', done: true };
  store.set(listAtom, { type: 'REPLACE', item: a, replacement: done });
  store.set(listAtom, { type: 'MOVE', match: (item) => item.id === 'a', index: 1 });
  assert.deepEqual(store.get(listAtom), [b, done]);
  assert.equal(store.get(listAtom)[1], done);
});

test('a change makes a new list, tells who shows it once, and leaves the old one be', () => {
  const { store, listAtom } = listOf('a', 'b', 'c');
  let told = 0;
  const stop = store.sub(listAtom, () => {
    told += 1;
  });
  const change = (action: ListAction<string>) => {
    const before = store.get(listAtom);
    const copy = [...before];
    told = 0;
    store.set(listAtom, action);
    assert.equal(told, 1, action.type);
    assert.notEqual(store.get(listAtom), before, action.type);
    assert.deepEqual(before, copy, `${action.type} changed the list that was shown`);
  };
  change({ type: 'PUT', item: 'd' });
  change({ type: 'REPLACE', item: 'a', replacement: 'z' });
  change({ type: 'MOVE', match: (item) => item === 'z', index: 3 });
  change({ type: 'DELETE', item: 'b' });
  assert.deepEqual(store.get(listAtom), ['c', 'd', 'z']);
  assert.equal(store.get(listAtom), store.get(listAtom));
  stop();
});

test('an action that changes nothing keeps the list and tells nobody', () => {
  const { store, listAtom } = listOf('a', 'b');
  const before = store.get(listAtom);
  let told = 0;
  const stop = store.sub(listAtom, () => {
    told += 1;
  });
  store.set(listAtom, { type: 'PUT', item: [] });
  store.set(listAtom, { type: 'DELETE', item: 'zzz' });
  store.set(listAtom, { type: 'REPLACE', item: 'zzz', replacement: 'late' });
  store.set(listAtom, { type: 'MOVE', match: () => false, index: 0 });
  assert.equal(store.get(listAtom), before);
  assert.equal(told, 0);
  stop();
});

test("the list given to PUT stays the caller's", () => {
  const store = createStore();
  const listAtom = createListAtom<string>();
  const mine = ['a', 'b'];
  store.set(listAtom, { type: 'PUT', item: mine });
  mine.push('mine alone');
  assert.deepEqual(store.get(listAtom), ['a', 'b']);
  store.set(listAtom, { type: 'PUT', item: 'c' });
  assert.deepEqual(mine, ['a', 'b', 'mine alone']);
  assert.deepEqual(store.get(listAtom), ['a', 'b', 'c']);
});

test('each list is its own, also when made for a key', () => {
  const store = createStore();
  // A family hands the key it makes a list for: the list is empty all the same.
  const family = atomFamily<string, TListAtom<string>>(createListAtom);
  store.set(family('one'), { type: 'PUT', item: 'a' });
  assert.deepEqual(store.get(family('one')), ['a']);
  assert.deepEqual(store.get(family('two')), []);
  assert.deepEqual(createStore().get(family('one')), [], 'nor does another store have it');
});
