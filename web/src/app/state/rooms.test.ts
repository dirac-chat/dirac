import test from 'node:test';
import assert from 'node:assert/strict';
import type { RoomSummary, SpaceNode } from '../../backend/protocol.gen';
import {
  Rooms,
  aliasOrRoomId,
  allParents,
  byActivity,
  byName,
  roomAvatarMxc,
  roomIdForAlias,
  roomToParentsOf,
  roomToUnreadOf,
  sameRoomToParents,
  sameRoomToUnread,
} from './rooms';

const room = (roomId: string, fields: Partial<RoomSummary> = {}): RoomSummary => ({
  roomId,
  name: roomId,
  membership: 'joined',
  isDirect: false,
  directTargets: [],
  isSpace: false,
  heroes: [],
  joinedCount: 2,
  invitedCount: 0,
  encrypted: false,
  tombstoned: false,
  unread: {
    messages: 0,
    notifications: 0,
    mentions: 0,
    server: { notifications: 0, highlights: 0 },
    markedUnread: false,
  },
  hasActiveCall: false,
  favorite: false,
  lowPriority: false,
  ...fields,
});

const lookup = (list: RoomSummary[]): Rooms => ({
  get: (roomId) => list.find((r) => r.roomId === roomId),
  all: () => list,
});

const space = (roomId: string, children: string[]): SpaceNode => ({
  roomId,
  children: children.map((child) => ({
    roomId: child,
    via: ['example.org'],
    suggested: false,
    ts: 0,
  })),
});

const unreadOf = (notifications: number, mentions = 0) => ({
  messages: notifications,
  notifications,
  mentions,
  server: { notifications: 0, highlights: 0 },
  markedUnread: false,
});

test('an alias leads to its room unless the room was replaced', () => {
  const rooms = lookup([
    room('!old:example.org', { canonicalAlias: '#lobby:example.org', tombstoned: true }),
    room('!new:example.org', { canonicalAlias: '#lobby:example.org' }),
    room('!plain:example.org'),
  ]);
  assert.equal(roomIdForAlias(rooms, '#lobby:example.org'), '!new:example.org');
  assert.equal(aliasOrRoomId(rooms, '!new:example.org'), '#lobby:example.org');
  assert.equal(aliasOrRoomId(rooms, '!old:example.org'), '!old:example.org');
  assert.equal(aliasOrRoomId(rooms, '!plain:example.org'), '!plain:example.org');
  assert.equal(aliasOrRoomId(rooms, '!unknown:example.org'), '!unknown:example.org');
});

test('rooms map to the spaces that list them, and cycles are cut', () => {
  const parents = roomToParentsOf([
    space('!top:x', ['!sub:x', '!a:x']),
    space('!sub:x', ['!b:x', '!top:x']),
  ]);
  assert.deepEqual([...(parents.get('!a:x') ?? [])], ['!top:x']);
  assert.deepEqual([...(parents.get('!b:x') ?? [])], ['!sub:x']);
  assert.equal(parents.has('!top:x'), false, 'a space is not made a child of its own child');
  assert.deepEqual([...allParents(parents, '!b:x')].sort(), ['!sub:x', '!top:x']);

  assert.equal(
    sameRoomToParents(
      parents,
      roomToParentsOf([space('!top:x', ['!sub:x', '!a:x']), space('!sub:x', ['!b:x'])])
    ),
    true
  );
  assert.equal(sameRoomToParents(parents, roomToParentsOf([space('!top:x', ['!a:x'])])), false);
});

test('unread counts add up into every space above a room', () => {
  const parents = roomToParentsOf([space('!top:x', ['!sub:x']), space('!sub:x', ['!b:x'])]);
  const unread = roomToUnreadOf(
    [
      room('!b:x', { unread: unreadOf(3, 1) }),
      room('!home:x', { unread: unreadOf(2) }),
      room('!quiet:x'),
      room('!invite:x', { membership: 'invited', unread: unreadOf(5) }),
      room('!marked:x', { unread: { ...unreadOf(0), markedUnread: true } }),
    ],
    parents
  );
  assert.deepEqual(unread.get('!b:x'), { total: 3, highlight: 1, from: null });
  assert.deepEqual(unread.get('!sub:x'), { total: 3, highlight: 1, from: new Set(['!b:x']) });
  assert.deepEqual(unread.get('!top:x'), { total: 3, highlight: 1, from: new Set(['!b:x']) });
  assert.deepEqual(unread.get('!home:x'), { total: 2, highlight: 0, from: null });
  assert.equal(unread.has('!quiet:x'), false);
  assert.equal(unread.has('!invite:x'), false, 'an invite is not unread');
  assert.equal(unread.get('!marked:x')?.total, 1);

  assert.equal(sameRoomToUnread(unread, new Map(unread)), true);
  const changed = new Map(unread);
  changed.set('!home:x', { total: 4, highlight: 0, from: null });
  assert.equal(sameRoomToUnread(unread, changed), false);
});

test('rooms sort by activity and by name', () => {
  const rooms = lookup([
    room('!1:x', { name: '#beta', recencyTs: 10 }),
    room('!2:x', { name: 'Alpha', recencyTs: 30 }),
    room('!3:x', { name: 'gamma' }),
  ]);
  assert.deepEqual(['!1:x', '!2:x', '!3:x'].sort(byActivity(rooms)), ['!2:x', '!1:x', '!3:x']);
  assert.deepEqual(['!3:x', '!1:x', '!2:x'].sort(byName(rooms)), ['!2:x', '!1:x', '!3:x']);
});

test('a direct chat shows the other person unless nobody has a picture', () => {
  const dm = room('!dm:x', {
    avatarUrl: 'mxc://example.org/room',
    heroes: [{ userId: '@b:x', avatarUrl: 'mxc://example.org/person' }],
  });
  assert.equal(roomAvatarMxc(dm, true), 'mxc://example.org/person');
  assert.equal(roomAvatarMxc(dm, false), 'mxc://example.org/room');
  assert.equal(
    roomAvatarMxc(room('!dm2:x', { avatarUrl: 'mxc://example.org/room' }), true),
    'mxc://example.org/room'
  );
});
