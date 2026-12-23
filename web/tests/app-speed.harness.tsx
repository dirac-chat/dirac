// The real app (`support/realApp.tsx`) with a busy account: the account of
// `support/mockWorld.ts` and 200 rooms more, each with its own messages and
// members, for measuring how much work the app does and what it keeps. The
// clock runs, unlike in `app-screens.html`.
//
//   app-speed.html#<path>

import type { Transport } from '../src/backend/client';
import type { Member, TimelineItem, UserRef } from '../src/backend/protocol.gen';
import { eventItem, member, roomDetails, roomSummary, textBody } from './support/fixtures';
import { MockBackend } from './support/mockBackend';
import { HOMESERVER, ME, makeWorld, otherAccount } from './support/mockWorld';
import { startRealApp } from './support/realApp';

const ROOM_COUNT = 200;
const MESSAGES = 60;
const MEMBERS = 40;
const MINUTE = 60_000;

export type AppSpeed = {
  /** The IDs of the rooms this page adds. */
  rooms: string[];
  /** A second account, which sees the same rooms. */
  other: string;
  /** Goes to an address of the app. */
  go: (path: string) => void;
  /** How many streams the app has open, by name. */
  open: () => Record<string, number>;
  /** How many commands the page ran since the last call. */
  ran: () => Record<string, number>;
  /** A message of somebody else arrives in a room. */
  message: (roomId: string, body: string) => void;
  /** Something changes in the room list, as another room's news would. */
  news: (roomId: string) => void;
  /** Who types in a room. */
  typing: (roomId: string, userIds: string[]) => void;
};

declare global {
  interface Window {
    appSpeed: AppSpeed;
  }
}

const now = Date.now();
const backend = new MockBackend({ account: ME, displayName: 'Wren' });
const world = makeWorld(backend, now);

const personOf = (index: number, room: number) => `@bird${(index * 7 + room) % 300}:example.org`;
const refOf = (userId: string): UserRef => ({
  userId,
  displayName: userId === ME ? 'Wren' : `Bird ${userId.slice(5, userId.indexOf(':'))}`,
});
const people = (room: number): Member[] => [
  member({ userId: ME, displayName: 'Wren', powerLevel: 100 }),
  ...Array.from({ length: MEMBERS - 1 }, (_, index) => {
    const userId = personOf(index, room);
    return member(refOf(userId));
  }),
];

const said = (room: number, index: number) => {
  const words = `Message ${index} of room ${room}, about the reeds and what was seen there`;
  // Every fifth room has another script and no emoji.
  if (room % 5 === 0 && index % 10 === 0) return textBody(`${words} 芦苇 القصب`);
  if (index % 7 === 3) {
    return textBody(`${words} in bold`, {
      format: 'org.matrix.custom.html',
      formatted_body: `<p>${words} <strong>in bold</strong> and <code>code ${room}</code></p><ul><li>one</li><li>two</li></ul>`,
    });
  }
  if (index % 11 === 5) return textBody(`${words}: see https://example.org/${room}/${index}`);
  return textBody(words);
};

const messageOf = (room: number, index: number): TimelineItem => {
  const sender = index % 9 === 0 ? ME : personOf(Math.floor(index / 3) % 12, room);
  return eventItem({
    id: `r${room}-m${index}`,
    eventId: `$r${room}-m${index}`,
    sender,
    senderProfile: refOf(sender),
    ts: now - (MESSAGES - index) * MINUTE - room * MINUTE,
    isOwn: sender === ME,
    body: said(room, index),
    reactions:
      index % 13 === 4 && room % 5 !== 0
        ? [{ key: '👍', senders: [{ userId: personOf(1, room), ts: now, pending: false }] }]
        : [],
  });
};

const numbers = Array.from({ length: ROOM_COUNT }, (_, index) => index);
const idOf = (index: number) => `!busy${index}:example.org`;
const summaries = numbers.map((index) =>
  roomSummary({
    roomId: idOf(index),
    name: `Reed bed ${index}`,
    recencyTs: now - (index + 1) * MINUTE,
    joinRule: 'invite',
    joinedCount: MEMBERS,
    encrypted: index % 3 === 0,
  })
);
world.rooms.push(...summaries);
[ME, otherAccount().account].forEach((account) => {
  backend.keyed('rooms', {}, world.rooms, account);
  numbers.forEach((index) => {
    const roomId = idOf(index);
    backend.value(
      'room',
      { roomId },
      roomDetails(summaries[index], { creators: [ME], ownPowerLevel: 100 }),
      account
    );
    backend.keyed('members', { roomId }, people(index), account);
    backend.list(
      'timeline',
      { roomId, focus: { t: 'live' }, showHidden: false },
      [
        { kind: 'virtual', id: `r${index}-start`, v: { t: 'timelineStart' } },
        ...Array.from({ length: MESSAGES }, (_, at) => messageOf(index, at)),
      ],
      account
    );
  });
});

const session = backend.fixture('session', {})!.get()!;
const other = otherAccount({ homeserver: HOMESERVER });
backend.mirror(other.account);
backend.value('session', {}, { ...session, userId: other.account }, other.account);
backend.keyed('spaces', {}, [], other.account);
backend.fixture('accounts', {}, null)!.upsert(other);

const open = () => {
  const streams: Record<string, number> = {};
  const { fixtures } = backend as unknown as { fixtures: Map<string, { open: number }> };
  fixtures.forEach((fixture, key) => {
    if (fixture.open === 0) return;
    const [, stream] = key.split('\n');
    streams[stream] = (streams[stream] ?? 0) + fixture.open;
  });
  return streams;
};

let arrived = 0;
window.appSpeed = {
  rooms: summaries.map(({ roomId }) => roomId),
  other: other.account,
  go: (path) => {
    window.location.hash = path;
  },
  open,
  ran: () => {
    const counts: Record<string, number> = {};
    backend.calls.splice(0).forEach(({ method }) => {
      counts[method] = (counts[method] ?? 0) + 1;
    });
    return counts;
  },
  message: (roomId, body) => {
    arrived += 1;
    backend.fixture('timeline', { roomId, focus: { t: 'live' }, showHidden: false })!.apply({
      op: 'pushBack',
      value: eventItem({
        id: `new${arrived}`,
        eventId: `$new${arrived}`,
        sender: personOf(1, 0),
        senderProfile: refOf(personOf(1, 0)),
        ts: Date.now(),
        body: textBody(body),
      }),
    });
  },
  news: (roomId) => {
    const rooms = backend.fixture('rooms', {})!;
    const room = rooms.get(roomId)!;
    rooms.upsert({
      ...room,
      unread: { ...room.unread, messages: room.unread.messages + 1, dot: true, activity: true },
    });
  },
  typing: (roomId, userIds) => backend.fixture('typing', { roomId })!.set(userIds),
};

// What a real host sends is a copy: the page holds nothing of the backend's own.
const { connect } = backend;
backend.connect = () => {
  const link = connect.call(backend);
  const host: Transport = { ...link, onMessage: () => undefined };
  link.onMessage = (down) => host.onMessage(structuredClone(down));
  return host;
};

startRealApp(backend, {
  config: {
    defaultHomeserver: 0,
    homeserverList: ['example.org'],
    allowCustomHomeservers: true,
  },
});
