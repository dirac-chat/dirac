import type { RoomSummary } from '../../../backend/protocol.gen';
import { roomUnread } from '../../state/rooms';

/** Of each group this many show at first. */
export const FIRST = 6;

/** The order the rooms had when the page opened, and those that came to it since. */
export type Order = {
  unread: readonly string[];
  rest: readonly string[];
};

/** Whether the page shows the room at all. */
export const listed = (room: RoomSummary): boolean => room.membership === 'joined' && !room.isSpace;

const newest = (a: RoomSummary, b: RoomSummary): number => (b.recencyTs ?? 0) - (a.recencyTs ?? 0);

/** What is unread, mentions first, and every other room; each by what was last active. */
export const orderOf = (rooms: readonly RoomSummary[]): Order => {
  const all = rooms.filter(listed).sort(newest);
  const mentions = (room: RoomSummary) => (roomUnread(room)?.highlight ? 1 : 0);
  const unread = all.filter(roomUnread).sort((a, b) => mentions(b) - mentions(a));
  const waiting = new Set(unread);
  return {
    unread: unread.map(({ roomId }) => roomId),
    rest: all.filter((room) => !waiting.has(room)).map(({ roomId }) => roomId),
  };
};

/**
 * The same order once the rooms have changed: nothing that shows moves. A
 * room with something new that did not show comes to the end of what is
 * unread, one joined since to the end of the rest. The same object while
 * nothing is to be added.
 */
export const keptOrder = (order: Order, rooms: readonly RoomSummary[]): Order => {
  const joined = new Map(rooms.filter(listed).map((room) => [room.roomId, room]));
  const inUnread = new Set(order.unread);
  const lately = order.rest.filter((roomId) => joined.has(roomId) && !inUnread.has(roomId));
  const showing = new Set(lately.slice(0, FIRST));
  const held = new Set(order.rest);
  const came = [...joined.values()]
    .filter((room) => roomUnread(room) && !inUnread.has(room.roomId) && !showing.has(room.roomId))
    .sort(newest)
    .reverse()
    .map(({ roomId }) => roomId);
  const added = [...joined.keys()].filter(
    (roomId) => !held.has(roomId) && !inUnread.has(roomId) && !came.includes(roomId)
  );
  if (came.length === 0 && added.length === 0) return order;
  return { unread: [...order.unread, ...came], rest: [...order.rest, ...added] };
};

/** The rooms of the two groups, none in both, without those one has left. */
export const groupsOf = (
  order: Order,
  rooms: readonly RoomSummary[]
): { unread: RoomSummary[]; lately: RoomSummary[] } => {
  const joined = new Map(rooms.filter(listed).map((room) => [room.roomId, room]));
  const inUnread = new Set(order.unread);
  const those = (ids: readonly string[]) =>
    ids.flatMap((roomId) => {
      const room = joined.get(roomId);
      return room ? [room] : [];
    });
  return {
    unread: those(order.unread),
    lately: those(order.rest.filter((roomId) => !inUnread.has(roomId))).slice(0, FIRST),
  };
};
