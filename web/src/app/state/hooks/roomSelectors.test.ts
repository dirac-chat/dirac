import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { atom } from 'jotai';
import type { RoomSummary } from '../../../backend/protocol.gen';
import type { RoomToParents } from '../../../types/matrix/room';
import type { Rooms } from '../rooms';
import {
  useDirects,
  useOrphanRooms,
  useOrphanSpaces,
  useRecursiveChildRoomScope,
  useRecursiveChildScope,
  useRecursiveChildSpaceScope,
  useSpaceChildren,
  useSpaces,
} from './roomSelectors';

// Which rooms each list has, as one render of it says. What a change of the
// rooms does to a list that is shown is in tests/shared-state.browser.mjs.

/** What a hook returns in a component. */
const shown = <T>(use: () => T): T => {
  const results: T[] = [];
  function Probe() {
    results.push(use());
    return null;
  }
  renderToString(createElement(Probe));
  return results[results.length - 1];
};

const summary = (roomId: string): RoomSummary =>
  ({
    roomId,
    name: roomId,
    membership: 'joined',
    isSpace: roomId.startsWith('!space'),
    // A room for calls is a room like another, and so is one of a type
    // this app does not know.
    roomType: { '!call:x': 'org.matrix.msc3417.call', '!odd:x': 'org.example.odd' }[roomId],
  } as RoomSummary);

// Two spaces side by side, a space within one of them, and a room or a
// direct chat at every depth.
const joined = [
  '!dm:x',
  '!space-b:x',
  '!in-sub:x',
  '!home:x',
  '!space-a:x',
  '!call:x',
  '!in-a:x',
  '!space-sub:x',
  '!dm-in-sub:x',
  '!odd:x',
  '!in-both:x',
  '!dm-in-a:x',
];
const byId = new Map(joined.map((roomId) => [roomId, summary(roomId)]));
const rooms: Rooms = { get: (roomId) => byId.get(roomId), all: () => [...byId.values()] };
const roomsAtom = atom(joined);
const directs = new Set(['!dm:x', '!dm-in-sub:x', '!dm-in-a:x', '!dm-elsewhere:x']);
const roomToParents: RoomToParents = new Map([
  ['!in-a:x', new Set(['!space-a:x'])],
  ['!dm-in-a:x', new Set(['!space-a:x'])],
  ['!space-sub:x', new Set(['!space-a:x'])],
  ['!in-sub:x', new Set(['!space-sub:x'])],
  ['!dm-in-sub:x', new Set(['!space-sub:x'])],
  ['!in-both:x', new Set(['!space-sub:x', '!space-b:x'])],
  // Listed by a space, but the account is not in it.
  ['!not-joined:x', new Set(['!space-a:x'])],
]);

test('Home has the rooms of no space that are not direct chats', () => {
  assert.deepEqual(
    shown(() => useOrphanRooms(rooms, roomsAtom, directs, roomToParents)),
    ['!home:x', '!call:x', '!odd:x']
  );
});

test('People has every direct chat, the ones in spaces too', () => {
  assert.deepEqual(
    shown(() => useDirects(rooms, roomsAtom, directs)),
    ['!dm:x', '!dm-in-sub:x', '!dm-in-a:x']
  );
});

test('the rail has the spaces that are in no other space', () => {
  assert.deepEqual(
    shown(() => useOrphanSpaces(rooms, roomsAtom, roomToParents)),
    ['!space-b:x', '!space-a:x']
  );
  assert.deepEqual(
    shown(() => useSpaces(rooms, roomsAtom)),
    ['!space-b:x', '!space-a:x', '!space-sub:x']
  );
});

test("a space's rooms are those at any depth below it, once each", () => {
  const below = (spaceId: string) =>
    shown(() => useSpaceChildren(roomsAtom, spaceId, useRecursiveChildScope(rooms, roomToParents)));
  assert.deepEqual(below('!space-a:x'), [
    '!in-sub:x',
    '!in-a:x',
    '!dm-in-sub:x',
    '!in-both:x',
    '!dm-in-a:x',
  ]);
  assert.deepEqual(below('!space-sub:x'), ['!in-sub:x', '!dm-in-sub:x', '!in-both:x']);
  assert.deepEqual(below('!space-b:x'), ['!in-both:x']);
  assert.deepEqual(below('!space-unknown:x'), []);
  assert.deepEqual(below(''), []);
});

test('a search of a space leaves its direct chats out', () => {
  const searched = (spaceId: string) =>
    shown(() =>
      useSpaceChildren(
        roomsAtom,
        spaceId,
        useRecursiveChildRoomScope(rooms, directs, roomToParents)
      )
    );
  assert.deepEqual(searched('!space-a:x'), ['!in-sub:x', '!in-a:x', '!in-both:x']);
  assert.deepEqual(searched('!space-b:x'), ['!in-both:x']);
});

test('the spaces below a space are those at any depth, not the space itself', () => {
  const deeper: RoomToParents = new Map(roomToParents).set('!space-b:x', new Set(['!space-sub:x']));
  const below = (spaceId: string, parents: RoomToParents) =>
    shown(() => useSpaceChildren(roomsAtom, spaceId, useRecursiveChildSpaceScope(rooms, parents)));
  assert.deepEqual(below('!space-a:x', roomToParents), ['!space-sub:x']);
  assert.deepEqual(below('!space-a:x', deeper), ['!space-b:x', '!space-sub:x']);
  assert.deepEqual(below('!space-b:x', roomToParents), []);
});

test('spaces that list each other end the search and hold the same rooms', () => {
  const circle: RoomToParents = new Map([
    ['!space-a:x', new Set(['!space-b:x'])],
    ['!space-b:x', new Set(['!space-a:x'])],
    ['!in-a:x', new Set(['!space-a:x'])],
  ]);
  ['!space-a:x', '!space-b:x'].forEach((spaceId) => {
    assert.deepEqual(
      shown(() => useSpaceChildren(roomsAtom, spaceId, useRecursiveChildScope(rooms, circle))),
      ['!in-a:x']
    );
  });
});

test('a room nothing is known of is in no list', () => {
  const unknown = atom(['!unknown:x']);
  const none: RoomToParents = new Map();
  const itsSpace: RoomToParents = new Map([['!unknown:x', new Set(['!space-a:x'])]]);
  const its = new Set(['!unknown:x']);
  assert.deepEqual(
    shown(() => [
      ...useOrphanRooms(rooms, unknown, new Set(), none),
      ...useDirects(rooms, unknown, its),
      ...useSpaces(rooms, unknown),
      ...useOrphanSpaces(rooms, unknown, none),
      ...useSpaceChildren(unknown, '!space-a:x', useRecursiveChildScope(rooms, itsSpace)),
      ...useSpaceChildren(unknown, '!space-a:x', useRecursiveChildSpaceScope(rooms, itsSpace)),
      ...useSpaceChildren(
        unknown,
        '!space-a:x',
        useRecursiveChildRoomScope(rooms, new Set(), itsSpace)
      ),
    ]),
    []
  );
});

test('an account in no room has empty lists', () => {
  const nothing = atom<string[]>([]);
  assert.deepEqual(
    shown(() => [
      useOrphanRooms(rooms, nothing, directs, roomToParents),
      useDirects(rooms, nothing, directs),
      useSpaces(rooms, nothing),
      useSpaceChildren(nothing, '!space-a:x', useRecursiveChildScope(rooms, roomToParents)),
    ]),
    [[], [], [], []]
  );
});
