import { syncJoinedKey, syncWaitingKey } from './accountDataMirror';
import { HIDDEN_MEDIA_SYNC_FEATURE } from './hiddenMediaSync';
import { ROOM_NOTIFICATION_SYNC_FEATURE } from './roomNotificationSync';

/*
 * What the page keeps for an account in the storage all its tabs share, and
 * in its query cache, goes when the account is removed from the device: a
 * later sign-in of the same user starts afresh, as after a sign-out of
 * v1.9.3, and nothing of it is left for the accounts that stay.
 */

type KeyStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> &
  Partial<Pick<Storage, 'key' | 'length'>>;

/** The rail's list of collapsed account groups (`AccountRail`). */
export const RAIL_COLLAPSED_KEY = 'dirac-rail-collapsed';

/**
 * The keys of the values the page stores per account, each the account's
 * user ID after a fixed prefix. Matched exactly: an older user ID may hold
 * an `@` of its own, so no key is taken for an account by its ending alone.
 */
export const accountStorageKeys = (account: string): string[] =>
  [
    'closedNavCategories',
    // Whether its closed sections were read since Direct merged into Home.
    'closedNavCategoriesMerged',
    'closedLobbyCategories',
    'navToActivePath',
    'openedSidebarFolder',
    // The spaces it keeps on the rail while collapsed (`railPins`).
    'railPinnedSpaces',
    'callPreferences',
    'hiddenMedia',
    'roomNotificationOverrides',
    // Whether it stays quiet on this device (`quietAccounts`).
    'quietAccount',
    'spaceRooms',
    // The servers added to Explore Rooms (`useExploreServers`).
    'exploreServers',
    // The settings it keeps, as the page last knew them (`preferences/layer`).
    'settingsOf',
  ]
    .map((prefix) => `${prefix}${account}`)
    .concat(
      [HIDDEN_MEDIA_SYNC_FEATURE, ROOM_NOTIFICATION_SYNC_FEATURE].flatMap((feature) => [
        // The marker last: without it nothing is written for the account.
        syncWaitingKey(feature, account),
        syncJoinedKey(feature, account),
      ])
    );

const browserStorage = (): KeyStorage | undefined => {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
};

/** The keys of `account`'s drafts in `storage`. */
const draftKeys = (account: string, storage: KeyStorage): string[] => {
  const draftOwner = `${JSON.stringify(account)} `;
  const { key, length } = storage;
  const keys =
    key !== undefined && length !== undefined
      ? Array.from({ length }, (_, at) => key.call(storage, at)).filter(
          (one): one is string => one !== null
        )
      : Object.keys(storage);
  return keys.filter(
    (one) =>
      one.startsWith(`dirac.draft.text:${draftOwner}`) ||
      one.startsWith(`dirac.draft.reply:${draftOwner}`)
  );
};

/**
 * What `account` stored per account, its drafts included, and whether the
 * rail has its group collapsed: read before its removal is asked for, and
 * deleted by `dropAccountStorage` once the backend has removed it.
 */
export const readAccountStorage = (
  account: string,
  storage: KeyStorage | undefined = browserStorage()
): Map<string, string> => {
  const read = new Map<string, string>();
  if (!storage) return read;
  try {
    [...accountStorageKeys(account), ...draftKeys(account, storage)].forEach((key) => {
      const value = storage.getItem(key);
      if (value !== null) read.set(key, value);
    });
    const collapsed: unknown = JSON.parse(storage.getItem(RAIL_COLLAPSED_KEY) ?? '[]');
    if (Array.isArray(collapsed) && collapsed.includes(account)) {
      read.set(RAIL_COLLAPSED_KEY, account);
    }
  } catch {
    // Storage unavailable: nothing read.
  }
  return read;
};

/**
 * Deletes what `readAccountStorage` read for `account`, after its removal:
 * each value only while it is still the one read, so that what a later
 * sign-in of the same user wrote meanwhile stays.
 */
export const dropAccountStorage = (
  account: string,
  read: ReadonlyMap<string, string>,
  storage: KeyStorage | undefined = browserStorage()
): void => {
  if (!storage) return;
  try {
    read.forEach((value, key) => {
      if (key === RAIL_COLLAPSED_KEY) {
        const now: unknown = JSON.parse(storage.getItem(key) ?? '[]');
        if (Array.isArray(now) && now.includes(account)) {
          storage.setItem(key, JSON.stringify(now.filter((entry) => entry !== account)));
        }
      } else if (storage.getItem(key) === value) storage.removeItem(key);
    });
  } catch {
    // Storage unavailable: nothing to delete.
  }
};

/**
 * Deletes what `account` stored per account, and takes it off the rail's
 * collapsed groups. Done before the account's session is removed, when no
 * later sign-in of the same user can have written anything yet; answers a
 * function that puts it all back, for a removal that fails.
 */
export const takeAccountStorage = (
  account: string,
  storage: KeyStorage | undefined = browserStorage()
): (() => void) => {
  if (!storage) return () => undefined;
  const taken = new Map<string, string>();
  try {
    [...accountStorageKeys(account), ...draftKeys(account, storage)].forEach((key) => {
      const value = storage.getItem(key);
      if (value === null) return;
      taken.set(key, value);
      storage.removeItem(key);
    });
    const collapsed: unknown = JSON.parse(storage.getItem(RAIL_COLLAPSED_KEY) ?? '[]');
    if (Array.isArray(collapsed) && collapsed.includes(account)) {
      storage.setItem(
        RAIL_COLLAPSED_KEY,
        JSON.stringify(collapsed.filter((entry) => entry !== account))
      );
      taken.set(RAIL_COLLAPSED_KEY, account);
    }
  } catch {
    // Storage unavailable: nothing to delete.
  }
  return () => {
    try {
      taken.forEach((value, key) => {
        if (key === RAIL_COLLAPSED_KEY) {
          const now: unknown = JSON.parse(storage.getItem(key) ?? '[]');
          const list = Array.isArray(now) ? now : [];
          if (!list.includes(value)) storage.setItem(key, JSON.stringify([...list, value]));
        } else if (storage.getItem(key) === null) storage.setItem(key, value);
      });
    } catch {
      // Storage unavailable: nothing to put back.
    }
  };
};
