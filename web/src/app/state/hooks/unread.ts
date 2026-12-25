import { useCallback, useRef, useSyncExternalStore } from 'react';
import { useStore } from 'jotai';
import type { RoomToUnread, Unread } from '../../../types/matrix/room';
import { roomToUnreadAtom, unreadEqual } from '../room/roomToUnread';

type UnreadAtom = typeof roomToUnreadAtom;

const same = (a: Unread | undefined, b: Unread | undefined): boolean =>
  a === b || (!!a && !!b && unreadEqual(a, b));

/**
 * What `read` finds in the unread state. As long as that says the same it is
 * the same object, and whoever shows it is not drawn again.
 */
const useUnreadIn = (
  unreadAtom: UnreadAtom,
  read: (roomToUnread: RoomToUnread) => Unread | undefined
): Unread | undefined => {
  const store = useStore();
  const last = useRef<Unread | undefined>(undefined);
  const subscribe = useCallback(
    (changed: () => void) => store.sub(unreadAtom, changed),
    [store, unreadAtom]
  );
  const now = () => {
    const found = read(store.get(unreadAtom));
    if (!same(last.current, found)) last.current = found;
    return last.current;
  };
  return useSyncExternalStore(subscribe, now, now);
};

/** What is unread in a room; nothing in one that is read, or not known. */
export const useRoomUnread = (roomId: string, unreadAtom: UnreadAtom): Unread | undefined =>
  useUnreadIn(unreadAtom, (roomToUnread) => roomToUnread.get(roomId));

const sumOf = (rooms: string[], roomToUnread: RoomToUnread): Unread | undefined => {
  const from = new Set(rooms.filter((roomId) => roomToUnread.has(roomId)));
  if (from.size === 0) return undefined;
  const sum = { total: 0, highlight: 0, from };
  from.forEach((roomId) => {
    const { total = 0, highlight = 0 } = roomToUnread.get(roomId) ?? {};
    sum.total += total;
    sum.highlight += highlight;
  });
  return sum;
};

/**
 * What is unread in several rooms together, naming those that are. A room with
 * a dot alone, or unread in its own row only, is one of them.
 */
export const useRoomsUnread = (rooms: string[], unreadAtom: UnreadAtom): Unread | undefined =>
  useUnreadIn(unreadAtom, (roomToUnread) => sumOf(rooms, roomToUnread));
