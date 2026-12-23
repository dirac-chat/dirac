import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from 'jotai';
import type { RoomToUnread, Unread } from '../../../types/matrix/room';
import { roomToUnreadAtom, unreadEqual } from './roomToUnread';
import { roomToParentsAtom } from './roomToParents';

const counts = (total: number, highlight = 0): Unread => ({ total, highlight, from: null });
const summed = (total: number, highlight: number, from: string[]): Unread => ({
  total,
  highlight,
  from: new Set(from),
});

test('the unread state starts empty and is replaced as a whole', () => {
  const store = createStore();
  assert.deepEqual(store.get(roomToUnreadAtom), new Map());
  store.set(roomToUnreadAtom, {
    type: 'SET',
    roomToUnread: new Map([
      ['!a:x', counts(3, 1)],
      ['!b:x', counts(0)],
    ]),
  });
  assert.deepEqual(store.get(roomToUnreadAtom).get('!a:x'), counts(3, 1));
  assert.deepEqual(store.get(roomToUnreadAtom).get('!b:x'), counts(0), 'a dot has no number');
  store.set(roomToUnreadAtom, { type: 'SET', roomToUnread: new Map([['!b:x', counts(2)]]) });
  assert.deepEqual(store.get(roomToUnreadAtom), new Map([['!b:x', counts(2)]]));
  assert.deepEqual(createStore().get(roomToUnreadAtom), new Map(), 'another store has its own');
});

test('what is given is taken as summed up already', () => {
  const store = createStore();
  store.set(roomToParentsAtom, {
    type: 'INITIALIZE',
    roomToParents: new Map([
      ['!a:x', new Set(['!space:x'])],
      ['!quiet:x', new Set(['!space:x'])],
    ]),
  });
  const given: [string, Unread][] = [
    ['!a:x', counts(3, 1)],
    ['!space:x', summed(3, 1, ['!a:x'])],
    ['!quiet:x', { ...counts(0), local: true }],
  ];
  store.set(roomToUnreadAtom, { type: 'SET', roomToUnread: new Map(given) });
  assert.deepEqual([...store.get(roomToUnreadAtom)], given);
  // Nor does a change of the spaces alone count anything again.
  const held = store.get(roomToUnreadAtom);
  store.set(roomToParentsAtom, { type: 'INITIALIZE', roomToParents: new Map() });
  assert.equal(store.get(roomToUnreadAtom), held);
});

test('the map is one object until it changes, and who shows it is told once', () => {
  const store = createStore();
  let told = 0;
  const stop = store.sub(roomToUnreadAtom, () => {
    told += 1;
  });
  store.set(roomToUnreadAtom, { type: 'SET', roomToUnread: new Map([['!a:x', counts(1)]]) });
  const held: RoomToUnread = store.get(roomToUnreadAtom);
  assert.equal(store.get(roomToUnreadAtom), held);
  store.set(roomToUnreadAtom, { type: 'SET', roomToUnread: new Map() });
  assert.equal(told, 2);
  assert.notEqual(store.get(roomToUnreadAtom), held);
  assert.deepEqual(held, new Map([['!a:x', counts(1)]]), 'the map shown before stays as it was');
  stop();
});

test('two unread states are equal with the same counts from the same rooms', () => {
  assert.equal(unreadEqual(counts(2, 1), counts(2, 1)), true);
  assert.equal(unreadEqual(counts(2, 1), counts(3, 1)), false);
  assert.equal(unreadEqual(counts(2, 1), counts(2, 0)), false);
  assert.equal(unreadEqual(counts(0), counts(0)), true);

  const both = summed(4, 0, ['!a:x', '!b:x']);
  assert.equal(unreadEqual(both, summed(4, 0, ['!b:x', '!a:x'])), true, 'in any order');
  assert.equal(unreadEqual(both, summed(4, 0, ['!a:x', '!c:x'])), false, 'another room');
  assert.equal(unreadEqual(both, summed(4, 0, ['!a:x'])), false, 'one room less');
  assert.equal(unreadEqual(summed(4, 0, ['!a:x']), both), false, 'one room more');
  assert.equal(unreadEqual(both, counts(4)), false, "a space's sum is not a room's count");
  assert.equal(unreadEqual(counts(4), both), false);
});

test("what shows in a room's own row only is another state", () => {
  assert.equal(unreadEqual(counts(0), { ...counts(0), local: true }), false);
  assert.equal(unreadEqual({ ...counts(0), local: true }, counts(0)), false);
  assert.equal(unreadEqual({ ...counts(0), local: true }, { ...counts(0), local: true }), true);
  assert.equal(unreadEqual(counts(0), { ...counts(0), local: false }), true, 'false is absent');
});
