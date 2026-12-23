import { WritableAtom, atom } from 'jotai';
import {
  atomWithLocalStorage,
  getLocalStorageItem,
  readStored,
  setLocalStorageItem,
} from './utils/atomWithLocalStorage';

const HIDDEN_MEDIA = 'hiddenMedia';

/**
 * Upper bound on the number of locally hidden media keys we retain. This is a
 * deliberately high ceiling — when it is exceeded the oldest-inserted keys are
 * evicted first (FIFO), so the oldest hides silently "reset".
 */
export const MAX_HIDDEN_MEDIA = 4000;

export type HiddenMediaAction =
  | { type: 'HIDE'; key: string }
  | { type: 'SHOW'; key: string }
  | { type: 'TOGGLE'; key: string }
  // Replace the whole synced portion (`user:` + `room:` subsets) in one
  // atomic write (used by the account-data sync so a remote update never
  // publishes an intermediate state back to the server).
  | { type: 'SET_SYNCED'; userIds: string[]; roomIds: string[] };

export type HiddenMediaAtom = WritableAtom<Set<string>, [HiddenMediaAction], undefined>;

/**
 * Build the storage key for an uploaded image/video attachment. Keyed by the
 * mxc content-URI (not the event id) so the same media stays hidden even when
 * it is reposted as a different event, with zero extra fetching/decoding.
 */
export const hiddenMediaKey = (mxcUrl: string): string => `media:${mxcUrl}`;

/**
 * Build the storage key for a link preview / embedded image-link. Keyed by the
 * URL string so collapsing a link collapses every preview of that same URL,
 * everywhere, including future reposts.
 */
export const hiddenUrlKey = (url: string): string => `url:${url}`;

/**
 * Build the storage key recording that the viewer revealed an item a *rule*
 * hides — a poster spoiler or the per-user media filter. Same identity as the
 * matching hide key (mxc for attachments, URL for previews) so a reveal
 * follows the media across reposts, timeline windows, room switches and the
 * image viewer alike. The rule itself is untouched; "Re-hide" removes this
 * key. Device-local like `media:` / `url:`, and never written for a manual
 * hide, which is a plain toggle on its own key (see state/mediaVisibility.ts).
 */
export const REVEALED_MEDIA_PREFIX = 'revealed:';
export const revealedMediaKey = (mxcUrl: string): string =>
  `${REVEALED_MEDIA_PREFIX}${hiddenMediaKey(mxcUrl)}`;
export const revealedUrlKey = (url: string): string =>
  `${REVEALED_MEDIA_PREFIX}${hiddenUrlKey(url)}`;

/**
 * Build the storage key for a per-user media filter ("blacklist"). When a
 * sender's key is in the set, all their image/video/sticker media renders
 * blurred by default and must be revealed per item (session only) — the
 * filter itself stays on until explicitly removed. Distinct from a poster-set
 * spoiler: the UI labels these "Filtered" so the viewer knows the blur comes
 * from their own filter, not sender intent.
 */
export const HIDDEN_USER_MEDIA_PREFIX = 'user:';
export const hiddenUserMediaKey = (userId: string): string =>
  `${HIDDEN_USER_MEDIA_PREFIX}${userId}`;

/**
 * Build the storage key for a per-room media auto-load kill switch. When a
 * room's key is in the set, media in that room is NOT fetched at all (same
 * "View" gating as the global "Disable Media Auto Load" setting) regardless
 * of that global setting. Room-level equivalent of the per-user filter, but
 * harder: it saves bandwidth by never requesting the media, instead of
 * blurring already-fetched media.
 */
export const HIDDEN_ROOM_MEDIA_PREFIX = 'room:';
export const hiddenRoomMediaKey = (roomId: string): string =>
  `${HIDDEN_ROOM_MEDIA_PREFIX}${roomId}`;

// Shared hover explanations for the "Hide User's Media" action, used by every
// surface that offers it (message context menu, profile options menu) so the
// wording never drifts between them.
export const HIDE_USER_MEDIA_TITLE =
  'Blur all media and link previews this user posts, everywhere, until revealed per item. ' +
  'Softer than blocking — their messages still arrive. Manage the list under ' +
  'Settings → Account → Hidden Media Users.';
export const UNHIDE_USER_MEDIA_TITLE = "Stop blurring this user's media and link previews.";

/**
 * An account's hidden-media set as stored on this device, read without
 * building its atom: for an account that is signed in but not shown.
 */
export const storedHiddenMedia = (userId: string): Set<string> =>
  new Set(getLocalStorageItem<string[]>(`${HIDDEN_MEDIA}${userId}`, []));

/** Whether the storage has a hidden-media list of the account, be it an empty one. */
export const hasStoredHiddenMedia = (userId: string): boolean =>
  Array.isArray(readStored(`${HIDDEN_MEDIA}${userId}`)?.value);

export const makeHiddenMediaAtom = (userId: string): HiddenMediaAtom => {
  const storeKey = `${HIDDEN_MEDIA}${userId}`;

  const baseHiddenMediaAtom = atomWithLocalStorage<Set<string>>(
    storeKey,
    (key) => new Set(getLocalStorageItem<string[]>(key, [])),
    (key, value) => setLocalStorageItem(key, Array.from(value))
  );

  const hiddenMediaAtom = atom<Set<string>, [HiddenMediaAction], undefined>(
    (get) => get(baseHiddenMediaAtom),
    (get, set, action) => {
      const current = get(baseHiddenMediaAtom);

      if (action.type === 'SET_SYNCED') {
        const isSyncedKey = (key: string): boolean =>
          key.startsWith(HIDDEN_USER_MEDIA_PREFIX) || key.startsWith(HIDDEN_ROOM_MEDIA_PREFIX);
        const desiredKeys = [
          ...action.userIds.map(hiddenUserMediaKey),
          ...action.roomIds.map(hiddenRoomMediaKey),
        ];
        const desired = new Set(desiredKeys);
        const currentSyncedKeys = Array.from(current).filter(isSyncedKey);
        const same =
          currentSyncedKeys.length === desired.size &&
          currentSyncedKeys.every((key) => desired.has(key));
        if (same) return;

        const next = new Set<string>();
        current.forEach((key) => {
          if (!isSyncedKey(key)) next.add(key);
        });
        desiredKeys.forEach((key) => next.add(key));
        while (next.size > MAX_HIDDEN_MEDIA) {
          const oldest = next.values().next().value as string | undefined;
          if (oldest === undefined) break;
          next.delete(oldest);
        }
        set(baseHiddenMediaAtom, next);
        return;
      }

      const has = current.has(action.key);

      const shouldHide = action.type === 'HIDE' || (action.type === 'TOGGLE' && !has);
      const shouldShow = action.type === 'SHOW' || (action.type === 'TOGGLE' && has);

      // No-op early-out keeps the Set (and its subscribers) referentially
      // stable when nothing actually changes.
      if (shouldHide && has) return;
      if (shouldShow && !has) return;

      const next = new Set(current);
      if (shouldShow) {
        next.delete(action.key);
      } else {
        next.add(action.key);
        // FIFO eviction: drop oldest-inserted keys past the ceiling.
        while (next.size > MAX_HIDDEN_MEDIA) {
          const oldest = next.values().next().value as string | undefined;
          if (oldest === undefined) break;
          next.delete(oldest);
        }
      }
      set(baseHiddenMediaAtom, next);
    }
  );

  return hiddenMediaAtom;
};
