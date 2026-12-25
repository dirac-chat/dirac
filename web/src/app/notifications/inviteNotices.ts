import type { RoomSummary } from '../../backend/protocol.gen';

/**
 * The invitations a sign-in is known to have, from its first whole list on,
 * and when it saw one go. It outlives an interruption of the list and what
 * follows it: what comes meanwhile is news.
 */
export type InviteMemory = { known?: Set<string>; gone: Map<string, number> };

export type InviteNoticesIO = {
  rooms: () => readonly RoomSummary[];
  /** Whether the list has every room the account is in or invited to. */
  complete: () => boolean;
  memory: InviteMemory;
  /**
   * Lets one tab tell of the invitation, unless one did since `wentAt`: that
   * one calls `take`, which says whether it does.
   */
  claim: (roomId: string, wentAt: number, take: () => boolean) => void;
  /** Tells of rooms that invited the account since the last time. */
  tell: (roomIds: string[]) => void;
  /** None of the rooms told of last invites the account any more. */
  over: () => void;
};

/** Long enough for all that one sync brings to be told together. */
const TOGETHER_MS = 50;

export const invitesBody = (count: number): string =>
  count === 1 ? 'You have a new invitation.' : `You have ${count} new invitations.`;

/**
 * Follows the invitations of an account and tells those that arrive. The
 * ones of its first whole list are known already. Returns what is to be
 * called when the room list changes, and what ends it.
 */
export const inviteNotices = ({ rooms, complete, memory, claim, tell, over }: InviteNoticesIO) => {
  /** The invitations of the last whole list, while nothing interrupts it. */
  let listed: Set<string> | undefined;
  let told: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  /** For this tab to tell, and not told yet. */
  const fresh = new Set<string>();

  const tellFresh = () => {
    timer = undefined;
    // One can go again at once.
    const news = [...fresh].filter((roomId) => memory.known?.has(roomId)).sort();
    fresh.clear();
    if (news.length === 0) return;
    told = news;
    tell(news);
  };
  const take = (roomId: string) => () => {
    if (stopped) return false;
    fresh.add(roomId);
    timer ??= setTimeout(tellFresh, TOGETHER_MS);
    return true;
  };

  const changed = () => {
    if (!complete()) {
      listed = undefined;
      return;
    }
    const all = rooms();
    const now = new Set(
      all.filter(({ membership }) => membership === 'invited').map(({ roomId }) => roomId)
    );
    const before = listed;
    listed = now;
    if (!memory.known) {
      Object.assign(memory, { known: new Set(now) });
      return;
    }
    const { known, gone } = memory;
    // A list that starts again comes in parts: a room it does not have yet is
    // no invitation that went.
    const there = new Set(all.map(({ roomId }) => roomId));
    [...known].forEach((roomId) => {
      if (now.has(roomId) || !(before?.has(roomId) || there.has(roomId))) return;
      known.delete(roomId);
      gone.set(roomId, Date.now());
    });
    if (told.length > 0 && !told.some((roomId) => known.has(roomId))) {
      told = [];
      over();
    }
    now.forEach((roomId) => {
      if (known.has(roomId)) return;
      known.add(roomId);
      claim(roomId, gone.get(roomId) ?? 0, take(roomId));
    });
  };

  return {
    changed,
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
};
