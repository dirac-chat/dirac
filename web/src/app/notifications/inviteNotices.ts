import type { RoomSummary } from '../../backend/protocol.gen';

export type InviteNoticesIO = {
  rooms: () => readonly RoomSummary[];
  /** Whether the list has every room the account is in or invited to. */
  complete: () => boolean;
  /** Tells of rooms that invited the account since the last time. */
  tell: (roomIds: string[]) => void;
  /** None of the rooms told of last invites the account any more. */
  over: () => void;
};

/** Long enough for all that one sync brings to be told together. */
const TOGETHER_MS = 50;

export const invitesBody = (count: number): string =>
  `You have ${count} new invitation ${count === 1 ? 'request' : 'requests'}.`;

/**
 * Follows the invitations of an account and tells those that arrive. The
 * ones there at the start are known already. Returns what is to be called
 * when the room list changes, and what ends it.
 */
export const inviteNotices = ({ rooms, complete, tell, over }: InviteNoticesIO) => {
  let known: Set<string> | undefined;
  let told: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Arrived, and not told yet. */
  const fresh = new Set<string>();

  const invited = () =>
    new Set(rooms().flatMap((room) => (room.membership === 'invited' ? [room.roomId] : [])));

  const changed = () => {
    const now = invited();
    if (!known || !complete()) {
      known = now;
      return;
    }
    const before = known;
    known = now;
    fresh.forEach((roomId) => {
      if (!now.has(roomId)) fresh.delete(roomId);
    });
    now.forEach((roomId) => {
      if (!before.has(roomId)) fresh.add(roomId);
    });
    if (told.length > 0 && !told.some((roomId) => now.has(roomId))) {
      told = [];
      over();
    }
    if (fresh.size === 0 || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (fresh.size === 0) return;
      told = [...fresh].sort();
      fresh.clear();
      tell(told);
    }, TOGETHER_MS);
  };

  return { changed, stop: () => clearTimeout(timer) };
};
