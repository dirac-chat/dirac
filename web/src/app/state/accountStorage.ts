import type { QueryClient } from '@tanstack/react-query';

/*
 * What the page keeps for an account in the storage all its tabs share, and
 * in its query cache, goes when the account is removed from the device: a
 * later sign-in of the same user starts afresh, as after a sign-out of
 * v1.9.3, and nothing of it is left for the accounts that stay.
 */

type KeyStorage = Pick<Storage, 'key' | 'length' | 'removeItem' | 'getItem' | 'setItem'>;

/** The rail's list of collapsed account groups (`AccountRail`). */
export const RAIL_COLLAPSED_KEY = 'dirac-rail-collapsed';

/**
 * Deletes every stored value of `account`: the stores kept per account name
 * it at the end of their key (`closedNavCategories@user:example.org`,
 * `last_active_path:@user:example.org`, ...). A user ID's localpart holds no
 * `@`, so a key that ends with `@user:example.org` is that account's and no
 * other's. The account also leaves the rail's collapsed groups.
 */
export const forgetAccountStorage = (account: string, storage?: KeyStorage): void => {
  let store = storage;
  try {
    store = store ?? window.localStorage;
  } catch {
    return;
  }
  if (!store) return;
  try {
    const keys: string[] = [];
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (key !== null && key.endsWith(account)) keys.push(key);
    }
    keys.forEach((key) => store?.removeItem(key));

    const collapsed: unknown = JSON.parse(store.getItem(RAIL_COLLAPSED_KEY) ?? '[]');
    if (Array.isArray(collapsed) && collapsed.includes(account)) {
      store.setItem(
        RAIL_COLLAPSED_KEY,
        JSON.stringify(collapsed.filter((entry) => entry !== account))
      );
    }
  } catch {
    // Storage unavailable: nothing to delete.
  }
};

/**
 * Drops every query of `account` from the page's query cache: each names the
 * account in its key (`[account, roomId, eventId, 'event.raw']`,
 * `['inbox-notifications', account, ...]`).
 */
export const dropAccountQueries = (client: QueryClient, account: string): void => {
  client.removeQueries({ predicate: (query) => query.queryKey.includes(account) });
};
