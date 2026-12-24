import { atom } from 'jotai';
import { RoomToUnread, Unread } from '../../../types/matrix/room';

/** The whole map, already summed up into the spaces. */
export type RoomToUnreadAction = { type: 'SET'; roomToUnread: RoomToUnread };

export const unreadEqual = (u1: Unread, u2: Unread): boolean => {
  const countEqual =
    u1.highlight === u2.highlight && u1.total === u2.total && !u1.local === !u2.local;

  if (!countEqual) return false;

  const f1 = u1.from;
  const f2 = u2.from;
  if (f1 === null && f2 === null) return true;
  if (f1 === null || f2 === null) return false;

  if (f1.size !== f2.size) return false;

  let fromEqual = true;
  f1?.forEach((item) => {
    if (!f2?.has(item)) {
      fromEqual = false;
    }
  });

  return fromEqual;
};

const baseRoomToUnread = atom<RoomToUnread>(new Map());
export const roomToUnreadAtom = atom<RoomToUnread, [RoomToUnreadAction], undefined>(
  (get) => get(baseRoomToUnread),
  (get, set, action) => {
    set(baseRoomToUnread, action.roomToUnread);
  }
);
