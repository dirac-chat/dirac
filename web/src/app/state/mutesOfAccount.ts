import { WritableAtom, atom } from 'jotai';
import type { RoomNotificationOverride, RoomNotificationOverrides } from '../notifications/types';
import type {
  RoomNotificationOverridesAction,
  RoomNotificationOverridesAtom,
} from './roomNotificationOverrides';

/*
 * A device can keep its rooms' notification settings to itself
 * (`roomNotificationSync.ts`), but not a mute the account has: the homeserver
 * sends no push for such a room, and the backend lets nothing in it notify,
 * count or ring. So the room shows as muted here too, on top of what this
 * device has of its own, and unmuting it here ends the account's mute.
 */

const NONE: ReadonlySet<string> = new Set();

export type ShownOverrides = {
  /** This device's own overrides with the account's mutes: what shows, and what the user changes. */
  shownAtom: RoomNotificationOverridesAtom;
  /**
   * Takes the rooms the backend says are muted, for whichever reason;
   * undefined while this device follows the account and its own say it all.
   */
  mutedAtom: WritableAtom<null, [ReadonlySet<string> | undefined], void>;
};

/**
 * `unmute` ends the account's mute of a room, and does nothing where it has
 * none. Until the backend says that the room is no longer muted it shows as
 * the user left it, and as muted again if that failed.
 */
export const makeShownOverrides = (
  ownAtom: RoomNotificationOverridesAtom,
  unmute: (roomId: string) => Promise<unknown>
): ShownOverrides => {
  const saidAtom = atom<ReadonlySet<string> | undefined>(undefined);
  const unmutingAtom = atom<ReadonlySet<string>>(NONE);

  const shownAtom = atom<RoomNotificationOverrides, [RoomNotificationOverridesAction], undefined>(
    (get) => {
      const own = get(ownAtom);
      const unmuting = get(unmutingAtom);
      const others = Array.from(get(saidAtom) ?? NONE).filter(
        (roomId) => !unmuting.has(roomId) && own[roomId]?.muted !== true
      );
      if (others.length === 0) return own;
      const muted = others.map((roomId) => [roomId, { ...own[roomId], muted: true }] as const);
      return { ...own, ...Object.fromEntries(muted) };
    },
    (get, set, action) => {
      if (action.type !== 'UPDATE' || get(saidAtom) === undefined) {
        set(ownAtom, action);
        return;
      }
      const { roomId, updater } = action;
      const shown: RoomNotificationOverride = get(shownAtom)[roomId] ?? {};
      const next = updater(shown);
      const wasMuted = shown.muted === true;
      // The account's mute does not become this device's own with another change.
      const own = (now: RoomNotificationOverride): RoomNotificationOverride =>
        wasMuted && next.muted ? { ...next, muted: now.muted } : next;
      set(ownAtom, { type: 'UPDATE', roomId, updater: own });
      if (!wasMuted || next.muted) return;
      set(unmutingAtom, new Set(get(unmutingAtom)).add(roomId));
      const over = () => {
        const others = Array.from(get(unmutingAtom)).filter((one) => one !== roomId);
        set(unmutingAtom, new Set(others));
      };
      // Where the backend had not said that it is muted, no word of its end follows.
      unmute(roomId).then(() => !get(saidAtom)?.has(roomId) && over(), over);
    }
  );

  const mutedAtom = atom(null, (get, set, muted: ReadonlySet<string> | undefined) => {
    set(saidAtom, muted);
    const unmuting = get(unmutingAtom);
    const still = Array.from(unmuting).filter((roomId) => muted?.has(roomId));
    if (still.length < unmuting.size) set(unmutingAtom, new Set(still));
  });

  return { shownAtom, mutedAtom };
};
