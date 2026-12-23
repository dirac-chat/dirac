import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from 'jotai';
import { allInvitesAtom } from './inviteList';
import { allRoomsAtom } from './roomList';
import { compareRoomsEqual } from './utils';

const lists = { 'the joined rooms': allRoomsAtom, 'the invitations': allInvitesAtom };

Object.entries(lists).forEach(([name, roomsAtom]) => {
  test(`${name} start empty and are replaced as a whole, in the order given`, () => {
    const store = createStore();
    assert.deepEqual(store.get(roomsAtom), []);
    store.set(roomsAtom, { type: 'INITIALIZE', rooms: ['!b:x', '!a:x'] });
    assert.deepEqual(store.get(roomsAtom), ['!b:x', '!a:x']);
    store.set(roomsAtom, { type: 'INITIALIZE', rooms: ['!c:x', '!b:x'] });
    assert.deepEqual(store.get(roomsAtom), ['!c:x', '!b:x']);
    store.set(roomsAtom, { type: 'INITIALIZE', rooms: [] });
    assert.deepEqual(store.get(roomsAtom), []);
  });

  test(`${name} are one array until they change, and tell who shows them once`, () => {
    const store = createStore();
    const shown: string[][] = [];
    const stop = store.sub(roomsAtom, () => shown.push(store.get(roomsAtom)));
    const first = ['!a:x'];
    store.set(roomsAtom, { type: 'INITIALIZE', rooms: first });
    const held = store.get(roomsAtom);
    assert.equal(store.get(roomsAtom), held);
    store.set(roomsAtom, { type: 'INITIALIZE', rooms: ['!a:x', '!b:x'] });
    assert.deepEqual(shown, [['!a:x'], ['!a:x', '!b:x']]);
    assert.deepEqual(held, ['!a:x'], 'the list shown before is left as it was');
    assert.deepEqual(first, ['!a:x'], 'and so is the one given');
    stop();
    store.set(roomsAtom, { type: 'INITIALIZE', rooms: [] });
    assert.equal(shown.length, 2);
  });
});

test('joined rooms and invitations are apart, and so are two stores', () => {
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: ['!room:x'] });
  store.set(allInvitesAtom, { type: 'INITIALIZE', rooms: ['!invite:x'] });
  assert.deepEqual(store.get(allRoomsAtom), ['!room:x']);
  assert.deepEqual(store.get(allInvitesAtom), ['!invite:x']);
  const other = createStore();
  assert.deepEqual(other.get(allRoomsAtom), []);
  assert.deepEqual(other.get(allInvitesAtom), []);
});

test('two room lists are equal with the same rooms in the same order', () => {
  assert.equal(compareRoomsEqual([], []), true);
  assert.equal(compareRoomsEqual(['!a:x', '!b:x'], ['!a:x', '!b:x']), true);
  assert.equal(compareRoomsEqual(['!a:x', '!b:x'], ['!b:x', '!a:x']), false, 'another order');
  assert.equal(compareRoomsEqual(['!a:x'], ['!a:x', '!b:x']), false, 'one more');
  assert.equal(compareRoomsEqual(['!a:x', '!b:x'], ['!a:x']), false, 'one less');
  assert.equal(compareRoomsEqual(['!a:x', '!b:x'], ['!a:x', '!c:x']), false, 'another room');
  assert.equal(compareRoomsEqual([], ['!a:x']), false);
  assert.equal(compareRoomsEqual(['!a:x'], ['!A:x']), false, 'room IDs keep their case');
});
