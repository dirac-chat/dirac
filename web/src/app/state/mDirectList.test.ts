import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from 'jotai';
import { mDirectAtom } from './mDirectList';

test('the direct chats start empty and are replaced as a whole', () => {
  const store = createStore();
  assert.deepEqual(store.get(mDirectAtom), new Set());
  store.set(mDirectAtom, { type: 'UPDATE', rooms: new Set(['!a:x', '!b:x']) });
  assert.deepEqual(store.get(mDirectAtom), new Set(['!a:x', '!b:x']));
  // A chat that is no longer direct goes: nothing is added to what was there.
  store.set(mDirectAtom, { type: 'UPDATE', rooms: new Set(['!b:x']) });
  assert.deepEqual(store.get(mDirectAtom), new Set(['!b:x']));
  assert.deepEqual(createStore().get(mDirectAtom), new Set(), 'another store has its own');
});

test('the direct chats are one set until they change, and tell who shows them once', () => {
  const store = createStore();
  let told = 0;
  const stop = store.sub(mDirectAtom, () => {
    told += 1;
  });
  const given = new Set(['!a:x']);
  store.set(mDirectAtom, { type: 'UPDATE', rooms: given });
  const held = store.get(mDirectAtom);
  assert.equal(store.get(mDirectAtom), held);
  store.set(mDirectAtom, { type: 'UPDATE', rooms: new Set<string>() });
  assert.equal(told, 2);
  assert.notEqual(store.get(mDirectAtom), held);
  assert.deepEqual(held, new Set(['!a:x']), 'the set shown before is left as it was');
  assert.deepEqual(given, new Set(['!a:x']));
  stop();
});
