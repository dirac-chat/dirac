import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { Provider, createStore } from 'jotai';
import type { RoomToUnread, Unread } from '../../../types/matrix/room';
import { roomToUnreadAtom } from '../room/roomToUnread';
import { useRoomUnread, useRoomsUnread } from './unread';

// What the hooks return for an unread state. When they draw their component
// again is in tests/shared-state.browser.mjs.

const counts = (total: number, highlight = 0): Unread => ({ total, highlight, from: null });

const state: RoomToUnread = new Map([
  ['!a:x', counts(3, 1)],
  ['!b:x', counts(2)],
  ['!dot:x', counts(0)],
  ['!own-row:x', { ...counts(0), local: true }],
  ['!space:x', { total: 5, highlight: 1, from: new Set(['!a:x', '!b:x']) }],
]);

/** What a hook returns in a component while the app's unread state is `state`. */
const shown = <T>(use: () => T, roomToUnread = state): T => {
  const store = createStore();
  store.set(roomToUnreadAtom, { type: 'SET', roomToUnread });
  const results: T[] = [];
  function Probe() {
    results.push(use());
    return null;
  }
  renderToString(createElement(Provider, { store }, createElement(Probe)));
  return results[results.length - 1];
};

test("a room's unread state is what is kept of it, or nothing", () => {
  const unread = (roomId: string) => shown(() => useRoomUnread(roomId, roomToUnreadAtom));
  assert.deepEqual(unread('!a:x'), counts(3, 1));
  assert.deepEqual(unread('!dot:x'), counts(0), 'unread with no number is not nothing');
  assert.deepEqual(unread('!own-row:x'), { ...counts(0), local: true });
  assert.deepEqual(unread('!space:x')?.from, new Set(['!a:x', '!b:x']));
  assert.equal(unread('!read:x'), undefined);
  assert.equal(unread(''), undefined);
});

test('the unread state of several rooms is their sum, and names the unread ones', () => {
  const unread = (...rooms: string[]) => shown(() => useRoomsUnread(rooms, roomToUnreadAtom));
  assert.deepEqual(unread('!a:x', '!read:x', '!b:x'), {
    total: 5,
    highlight: 1,
    from: new Set(['!a:x', '!b:x']),
  });
  assert.equal(unread('!read:x'), undefined, 'rooms that are all read have none');
  assert.equal(unread(), undefined);
});

test('a room with a dot, or unread in its own row only, makes several rooms unread', () => {
  // Home's Mark as Read is offered for them.
  ['!dot:x', '!own-row:x'].forEach((roomId) => {
    const unread = shown(() => useRoomsUnread(['!read:x', roomId], roomToUnreadAtom));
    assert.equal(unread?.total, 0);
    assert.equal(unread?.highlight, 0);
    assert.deepEqual(unread?.from, new Set([roomId]));
  });
});

test('summing up leaves the state it reads as it was', () => {
  const before = structuredClone(state);
  shown(() => useRoomsUnread(['!space:x', '!a:x'], roomToUnreadAtom));
  assert.deepEqual(state, before);
});
