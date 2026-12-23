import { WritableAtom, atom } from 'jotai';
import {
  RegularNotificationLevel,
  RoomNotificationOverride,
  RoomNotificationOverrides,
  SpecialNotificationLevel,
} from '../notifications/types';
import {
  claimLegacyRoomNotificationOverrides,
  clearLegacyRoomNotificationOverrides,
} from './settings';
import {
  atomWithLocalStorage,
  getLocalStorageItem,
  readStored,
  setLocalStorageItem,
} from './utils/atomWithLocalStorage';

const ROOM_NOTIFICATION_OVERRIDES = 'roomNotificationOverrides';

export type RoomNotificationOverridesAction =
  | {
      type: 'UPDATE';
      roomId: string;
      updater: (current: RoomNotificationOverride) => RoomNotificationOverride;
    }
  // Replace the whole map in one atomic write (used by the account-data sync
  // so a remote adoption never publishes an intermediate state back).
  | { type: 'SET_SYNCED'; overrides: RoomNotificationOverrides };

export type RoomNotificationOverridesAtom = WritableAtom<
  RoomNotificationOverrides,
  [RoomNotificationOverridesAction],
  undefined
>;

/**
 * Apply `updater` to one room's override, dropping the room from the map when
 * every control comes back `undefined` (i.e. "Default" everywhere). An empty
 * object and an absent room mean the same thing to the policy resolver, so
 * only one of them is ever stored — this is the single place that rule lives.
 */
export const updateRoomNotificationOverride = (
  roomOverrides: RoomNotificationOverrides,
  roomId: string,
  updater: (current: RoomNotificationOverride) => RoomNotificationOverride
): RoomNotificationOverrides => {
  const current = roomOverrides[roomId] ?? {};
  const next = updater(current);
  const hasValues = Object.values(next).some((value) => value !== undefined);

  if (!hasValues) {
    const rest = { ...roomOverrides };
    delete rest[roomId];
    return rest;
  }

  return {
    ...roomOverrides,
    [roomId]: next,
  };
};

// Tolerant of a missing (or, in hand-edited storage, null) side: this runs on
// every write, so a single bad entry must not be able to wedge all four
// controls.
const sameOverride = (left?: RoomNotificationOverride, right?: RoomNotificationOverride): boolean =>
  left?.regularMessages === right?.regularMessages &&
  left?.specialMessages === right?.specialMessages &&
  left?.suppressAtRoom === right?.suppressAtRoom &&
  left?.muted === right?.muted;

export const sameRoomNotificationOverrides = (
  left: RoomNotificationOverrides,
  right: RoomNotificationOverrides
): boolean => {
  const leftRooms = Object.keys(left);
  if (leftRooms.length !== Object.keys(right).length) return false;
  return leftRooms.every((roomId) => {
    const other = right[roomId];
    return other !== undefined && sameOverride(left[roomId], other);
  });
};

// Keyed by the level rather than listed, so adding a member to either union is
// a compile error right here instead of a new level the sanitizer silently
// strips back to `Default`.
const REGULAR_LEVELS: Record<RegularNotificationLevel, true> = {
  notify_loud: true,
  notify_silent: true,
  show_unread: true,
  ignore: true,
};

const SPECIAL_LEVELS: Record<SpecialNotificationLevel, true> = {
  notify_loud: true,
  notify_silent: true,
  show_ping: true,
  disable: true,
};

const isKnownLevel = <T extends string>(levels: Record<T, true>, value: unknown): value is T =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(levels, value);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const sanitizeOverride = (value: unknown): RoomNotificationOverride | undefined => {
  if (!isPlainObject(value)) return undefined;

  const override: RoomNotificationOverride = {};
  const { regularMessages, specialMessages } = value;
  if (isKnownLevel(REGULAR_LEVELS, regularMessages)) override.regularMessages = regularMessages;
  if (isKnownLevel(SPECIAL_LEVELS, specialMessages)) override.specialMessages = specialMessages;
  if (value.suppressAtRoom === true) override.suppressAtRoom = true;
  if (value.muted === true) override.muted = true;

  // An override with nothing left in it means "Default", which is stored as
  // the room being absent — same rule as `updateRoomNotificationOverride`.
  return Object.keys(override).length === 0 ? undefined : override;
};

/**
 * Rebuild an overrides map out of untrusted input — storage that was written by
 * a newer build, hand-edited, or (later) adopted off account data. Rooms whose
 * value is not an object are dropped, and every entry is narrowed to exactly
 * the four known controls with known values, so nothing the policy resolver
 * cannot read ever reaches it. A fifth level from a future version therefore
 * degrades to `Default` instead of wedging the room.
 */
export const sanitizeRoomNotificationOverrides = (value: unknown): RoomNotificationOverrides => {
  if (!isPlainObject(value)) return {};

  const sanitized: RoomNotificationOverrides = {};
  Object.keys(value).forEach((roomId) => {
    const override = sanitizeOverride(value[roomId]);
    if (override) sanitized[roomId] = override;
  });
  return sanitized;
};

/**
 * An account's overrides as stored on this device, read without building its
 * atom: for an account that is signed in but not shown. The legacy map is
 * left alone; it goes to the account whose atom claims it.
 */
export const storedRoomNotificationOverrides = (userId: string): RoomNotificationOverrides =>
  sanitizeRoomNotificationOverrides(
    getLocalStorageItem<unknown>(`${ROOM_NOTIFICATION_OVERRIDES}${userId}`, {})
  );

/** Whether the storage has an overrides map of the account, be it an empty one. */
export const hasStoredRoomNotificationOverrides = (userId: string): boolean =>
  isPlainObject(readStored(`${ROOM_NOTIFICATION_OVERRIDES}${userId}`)?.value);

export const makeRoomNotificationOverridesAtom = (
  userId: string
): RoomNotificationOverridesAtom => {
  const storeKey = `${ROOM_NOTIFICATION_OVERRIDES}${userId}`;

  /**
   * Read the per-account map, migrating once from the old location. Before
   * this atom existed the overrides lived inside the device-wide `settings`
   * blob, which was not scoped per account — so the legacy copy is taken away
   * as soon as it has been claimed, and the next account to log in on this
   * device starts empty instead of inheriting someone else's rooms.
   */
  const readOverrides = (key: string): RoomNotificationOverrides => {
    if (localStorage.getItem(key) !== null) {
      return sanitizeRoomNotificationOverrides(getLocalStorageItem<unknown>(key, {}));
    }

    const legacy = sanitizeRoomNotificationOverrides(claimLegacyRoomNotificationOverrides());
    if (Object.keys(legacy).length === 0) return {};

    // Write first, clear second: a crash in between costs nothing, the other
    // order would lose the map.
    setLocalStorageItem(key, legacy);
    clearLegacyRoomNotificationOverrides();
    return legacy;
  };

  const baseOverridesAtom = atomWithLocalStorage<RoomNotificationOverrides>(
    storeKey,
    readOverrides,
    (key, value) => setLocalStorageItem(key, value)
  );

  const roomNotificationOverridesAtom = atom<
    RoomNotificationOverrides,
    [RoomNotificationOverridesAction],
    undefined
  >(
    (get) => get(baseOverridesAtom),
    (get, set, action) => {
      const current = get(baseOverridesAtom);

      // Only the room menu writes UPDATE, with values from its own option
      // lists, so that path is trusted and deliberately left unsanitized;
      // SET_SYNCED is not, because it carries whatever another device sent.
      const next =
        action.type === 'SET_SYNCED'
          ? sanitizeRoomNotificationOverrides(action.overrides)
          : updateRoomNotificationOverride(current, action.roomId, action.updater);

      // No-op early-out keeps the map (and its subscribers) referentially
      // stable when nothing actually changes — picking "Default" on a room
      // that had no override at all is the common case here.
      if (sameRoomNotificationOverrides(current, next)) return;

      set(baseOverridesAtom, next);
    }
  );

  return roomNotificationOverridesAtom;
};
