import test from 'node:test';
import assert from 'node:assert/strict';
import type { RoomSummary, SpaceNode } from '../../backend/protocol.gen';
import {
  Rooms,
  aliasOrRoomId,
  allParents,
  byActivity,
  byName,
  encryptedRoomIds,
  roomAvatarMxc,
  roomIdForAlias,
  roomToParentsOf,
  roomToUnreadOf,
  roomUnread,
  sameRoomToParents,
  sameRoomToUnread,
  threadUnread,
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
  encryptionKnown: true,
  tombstoned: false,
  unread: {
    messages: 0,
    notifications: 0,
    mentions: 0,
    muted: false,
    local: false,
    server: { notifications: 0, highlights: 0 },
    markedUnread: false,
    listed: 0,
    dot: false,
    activity: false,
    provisional: false,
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
  muted: false,
  local: false,
  server: { notifications: 0, highlights: 0 },
  markedUnread: false,
  listed: 0,
  dot: notifications > 0,
  activity: notifications > 0,
  provisional: false,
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
  const unread = roomToUnreadOf(
    [
      room('!b:x', { unread: unreadOf(3, 1) }),
      room('!home:x', { unread: unreadOf(2) }),
      room('!quiet:x'),
      room('!invite:x', { membership: 'invited', unread: unreadOf(5) }),
      // The backend counts a marked room as one where messages are counted.
      room('!marked:x', { unread: { ...unreadOf(1), messages: 0, markedUnread: true, dot: true } }),
      room('!markedquiet:x', { unread: { ...unreadOf(0), markedUnread: true, dot: true } }),
      // The newest message unread, though nothing counts: unread all the same.
      room('!latest:x', { unread: { ...unreadOf(0), dot: true } }),
      room('!muted:x', { unread: { ...unreadOf(0), messages: 7, muted: true } }),
      room('!ignored:x', { unread: { ...unreadOf(0), messages: 4, local: true, dot: true } }),
    ],
    roomToParentsOf([
      space('!top:x', ['!sub:x', '!muted:x', '!ignored:x']),
      space('!sub:x', ['!b:x']),
    ])
  );
  assert.deepEqual(unread.get('!b:x'), { total: 3, highlight: 1, from: null });
  assert.deepEqual(unread.get('!sub:x'), { total: 3, highlight: 1, from: new Set(['!b:x']) });
  assert.deepEqual(unread.get('!top:x'), { total: 3, highlight: 1, from: new Set(['!b:x']) });
  assert.deepEqual(unread.get('!home:x'), { total: 2, highlight: 0, from: null });
  assert.equal(unread.has('!quiet:x'), false);
  assert.equal(unread.has('!invite:x'), false, 'an invite is not unread');
  assert.equal(unread.get('!marked:x')?.total, 1);
  assert.equal(unread.has('!muted:x'), false, 'a muted room shows nothing unread');
  assert.deepEqual(unread.get('!markedquiet:x'), { total: 0, highlight: 0, from: null });
  assert.deepEqual(unread.get('!latest:x'), { total: 0, highlight: 0, from: null });
  // A room set to ignore its messages is unread in its own row only.
  assert.deepEqual(unread.get('!ignored:x'), { total: 0, highlight: 0, from: null, local: true });
  assert.equal(unread.get('!top:x')?.from?.has('!ignored:x'), false);

  const quiet = new Map(unread);
  quiet.set('!home:x', { total: 2, highlight: 0, from: null, local: true });
  assert.equal(sameRoomToUnread(unread, quiet), false);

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

/** A room list that is a new array after each change, as the replica's is. */
const listOf = (list: RoomSummary[]) => ({ all: () => list });

test('a room that turns encryption on is counted as encrypted from then on', () => {
  const before = encryptedRoomIds(listOf([room('!plain:example.org', { encrypted: false })]));
  assert.equal(before.has('!plain:example.org'), false);
  const after = encryptedRoomIds(listOf([room('!plain:example.org', { encrypted: true })]));
  assert.equal(after.has('!plain:example.org'), true);
  assert.notEqual(after, before, 'a new set, so notification targets are worked out again');
});

test('a change that leaves encryption alone keeps the same set of encrypted rooms', () => {
  const first = encryptedRoomIds(
    listOf([room('!secret:example.org', { encrypted: true }), room('!plain:example.org')])
  );
  const renamed = encryptedRoomIds(
    listOf([
      room('!secret:example.org', { encrypted: true, name: 'Renamed' }),
      room('!plain:example.org'),
    ])
  );
  assert.equal(renamed, first);
});

test("a thread's row reads its counts as its room's row reads the room's", () => {
  const cases = [
    { messages: 0, notifications: 0, mentions: 0 },
    // Unread, but nothing that notifies: a dot on both rows.
    { messages: 1, notifications: 0, mentions: 0 },
    { messages: 2, notifications: 2, mentions: 0 },
    { messages: 3, notifications: 3, mentions: 1 },
  ];
  cases.forEach((counts) => {
    // The room shows as unread (`dot`) when a message in it is unread.
    const dot = counts.messages > 0;
    const shown = roomUnread(
      room('!r:example.org', { unread: { ...unreadOf(0), ...counts, dot } })
    );
    const thread = threadUnread(counts);
    assert.deepEqual(
      thread,
      shown && { total: shown.total, highlight: shown.highlight },
      JSON.stringify(counts)
    );
  });
  assert.deepEqual(threadUnread({ messages: 1, notifications: 0, mentions: 0 }), {
    total: 0,
    highlight: 0,
  });
});
