import { atom } from 'jotai';
import type { RoomToUnread, Unread } from '../../../types/matrix/room';

export type RoomToUnreadAction = { type: 'SET'; roomToUnread: RoomToUnread };

const sameRooms = (a: Unread['from'], b: Unread['from']): boolean => {
  if (!a || !b) return a === b;
  return a.size === b.size && [...a].every((roomId) => b.has(roomId));
};

/** Whether two unread states show the same, and come from the same rooms. */
export const unreadEqual = (a: Unread, b: Unread): boolean =>
  a.total === b.total &&
  a.highlight === b.highlight &&
  !!a.local === !!b.local &&
  sameRooms(a.from, b.from);

const unreadAtom = atom<RoomToUnread>(new Map());

/**
 * What is unread in each room, and summed up in each space; kept by
 * `useBindAtoms`. A room without an entry is read, and one with a total of 0
 * is unread without a number. A map that was given out never changes.
 */
export const roomToUnreadAtom = atom<RoomToUnread, [RoomToUnreadAction], undefined>(
  (get) => get(unreadAtom),
  (_get, set, { roomToUnread }) => {
    set(unreadAtom, roomToUnread);
  }
);
