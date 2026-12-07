import test from 'node:test';
import assert from 'node:assert/strict';
import type { RoomSummary, SpaceNode } from '../../../../backend/protocol.gen';

// What the module pulls in reads the browser's storage when it loads.
const memory = new Map<string, string>();
Reflect.set(globalThis, 'localStorage', {
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: (key: string, value: string) => memory.set(key, value),
  removeItem: (key: string) => memory.delete(key),
});
const load = () => import('./accountOverview');

const room = (roomId: string, extra: Partial<RoomSummary> = {}): RoomSummary =>
  ({
    roomId,
    name: roomId,
    membership: 'joined',
    isDirect: false,
    directTargets: [],
    isSpace: false,
    unread: { messages: 0, notifications: 0, mentions: 0, muted: false, local: false, dot: false },
    ...extra,
  } as unknown as RoomSummary);

const unread = (notifications: number, mentions = 0, muted = false) =>
  ({
    messages: notifications,
    notifications,
    mentions,
    muted,
    local: false,
    dot: true,
  } as never);

const space = (roomId: string, children: string[]): SpaceNode => ({
  roomId,
  children: children.map((child) => ({ roomId: child, via: ['example.org'] })) as never,
});

const club = room('!club:example.org', { isSpace: true, name: 'Book Club' });
const gym = room('!gym:example.org', { isSpace: true, name: 'Climbing Gym' });
const sub = room('!sub:example.org', { isSpace: true, name: 'Climbing Gym, routes' });
const chat = room('!chat:example.org', { unread: unread(2) });
const routes = room('!routes:example.org', { unread: unread(3, 1) });
const shared = room('!shared:example.org', { unread: unread(1) });
const dm = room('!dm:example.org', { isDirect: true, unread: unread(4, 4) });
const lobby = room('!lobby:example.org', { unread: unread(5) });
const quiet = room('!quiet:example.org', { unread: unread(9, 0, true) });
const invite = room('!invite:example.org', { membership: 'invited' });

const rooms = [club, gym, sub, chat, routes, shared, dm, lobby, quiet, invite];
const spaces = [
  space(club.roomId, [chat.roomId, shared.roomId]),
  space(gym.roomId, [sub.roomId, shared.roomId]),
  space(sub.roomId, [routes.roomId]),
];

test('spaces keep the saved order and folders, the rest after them', async () => {
  const { accountOverview, spacesOf } = await load();
  const overview = accountOverview(rooms, spaces, {
    sidebar: [gym.roomId, { id: 'f', name: 'Folder', content: [club.roomId] }],
  });
  assert.deepEqual(spacesOf(overview.items), [gym.roomId, club.roomId]);
  assert.equal(typeof overview.items[1], 'object');
  const unsorted = accountOverview(rooms, spaces, undefined);
  assert.deepEqual(new Set(spacesOf(unsorted.items)), new Set([club.roomId, gym.roomId]));
});

test('a space counts its subspaces, and a room in two spaces in each', async () => {
  const { accountOverview } = await load();
  const overview = accountOverview(rooms, spaces, undefined);
  assert.equal(overview.unreadOf(gym.roomId)?.total, 4);
  assert.equal(overview.unreadOf(gym.roomId)?.highlight, 1);
  assert.equal(overview.unreadOf(club.roomId)?.total, 3);
});

test('Home counts direct chats, rooms in no space and invites; muted rooms count nowhere', async () => {
  const { accountOverview } = await load();
  const overview = accountOverview(rooms, spaces, undefined);
  // dm 4 (4 mentions) + lobby 5 + one invite.
  assert.equal(overview.home?.total, 10);
  assert.equal(overview.home?.highlight, 5);
  // Every room once: chat 2, routes 3, shared 1, dm 4, lobby 5, the invite.
  assert.equal(overview.all?.total, 16);
});

test('a space whose own space is in another space is not on the rail', async () => {
  const { accountOverview, spacesOf } = await load();
  const overview = accountOverview(rooms, spaces, undefined);
  assert.ok(!spacesOf(overview.items).includes(sub.roomId));
});
