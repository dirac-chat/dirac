import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from 'jotai';
import type { RoomToParents } from '../../../types/matrix/room';
import { roomToParentsAtom } from './roomToParents';

const parentsOf = (entries: Record<string, string[]>): RoomToParents =>
  new Map(Object.entries(entries).map(([roomId, parents]) => [roomId, new Set(parents)]));

test('the spaces of the rooms start empty and are replaced as a whole', () => {
  const store = createStore();
  assert.deepEqual(store.get(roomToParentsAtom), new Map());
  const first = parentsOf({ '!a:x': ['!s:x', '!t:x'], '!b:x': ['!s:x'] });
  store.set(roomToParentsAtom, { type: 'INITIALIZE', roomToParents: first });
  assert.deepEqual(
    store.get(roomToParentsAtom),
    parentsOf({ '!a:x': ['!s:x', '!t:x'], '!b:x': ['!s:x'] })
  );
  // A room taken out of its space is in none, not where it was.
  const second = parentsOf({ '!a:x': ['!t:x'] });
  store.set(roomToParentsAtom, { type: 'INITIALIZE', roomToParents: second });
  assert.deepEqual(store.get(roomToParentsAtom), parentsOf({ '!a:x': ['!t:x'] }));
  assert.deepEqual(createStore().get(roomToParentsAtom), new Map(), 'another store has its own');
});

test('the map is one object until it changes, and who shows it is told once', () => {
  const store = createStore();
  let told = 0;
  const stop = store.sub(roomToParentsAtom, () => {
    told += 1;
  });
  store.set(roomToParentsAtom, {
    type: 'INITIALIZE',
    roomToParents: parentsOf({ '!a:x': ['!s:x'] }),
  });
  const held = store.get(roomToParentsAtom);
  assert.equal(store.get(roomToParentsAtom), held);
  store.set(roomToParentsAtom, { type: 'INITIALIZE', roomToParents: new Map() });
  assert.equal(told, 2);
  assert.notEqual(store.get(roomToParentsAtom), held);
  assert.deepEqual(held, parentsOf({ '!a:x': ['!s:x'] }), 'the map shown before stays as it was');
  stop();
});
