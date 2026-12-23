import type { Rooms } from './rooms';

/**
 * Rooms an account just created that its room list does not have yet: the
 * homeserver has made them, and the next sync brings them. Until then such a
 * room is on its way, not one the account is not in.
 */
const awaited = new Map<string, Set<string>>();

/** Notes a room the account created, unless its room list has it already. */
export const awaitCreatedRoom = (
  account: string,
  roomId: string,
  rooms: Pick<Rooms, 'get'>
): void => {
  if (rooms.get(roomId)) return;
  const own = awaited.get(account) ?? new Set<string>();
  own.add(roomId);
  awaited.set(account, own);
};

/**
 * Forgets the rooms the room list has now. One that leaves the list later is
 * then a room like any other the account is not in.
 */
export const settleCreatedRooms = (account: string, rooms: Pick<Rooms, 'get'>): void => {
  const own = awaited.get(account);
  own?.forEach((roomId) => {
    if (rooms.get(roomId)) own.delete(roomId);
  });
  if (own?.size === 0) awaited.delete(account);
};

export const isCreatedRoomAwaited = (account: string, roomId: string): boolean =>
  awaited.get(account)?.has(roomId) ?? false;
