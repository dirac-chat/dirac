import { toCurrentAppPath } from './pathCompat';

const lastActivePathKey = (account: string): string => `last_active_path:${account}`;

export const setLastActivePath = (account: string, path: string): void => {
  localStorage.setItem(lastActivePathKey(account), path);
};
/** The account's last address, an old Direct or Inbox one mapped onto Home. */
export const getLastActivePath = (account: string): string | undefined => {
  const path = localStorage.getItem(lastActivePathKey(account));
  return path ? toCurrentAppPath(path) : undefined;
};
export const deleteLastActivePath = (account: string): void => {
  localStorage.removeItem(lastActivePathKey(account));
};

// The address the app kept before it kept one per account.
const LEGACY_LAST_ACTIVE_PATH_KEY = 'last_active_path';

/**
 * Gives the address the app kept before it kept one per account to the one
 * account it can have belonged to, when that account has none of its own.
 */
export const adoptLegacyLastActivePath = (account: string): void => {
  const legacy = localStorage.getItem(LEGACY_LAST_ACTIVE_PATH_KEY);
  if (legacy === null) return;
  if (legacy && localStorage.getItem(lastActivePathKey(account)) === null) {
    setLastActivePath(account, legacy);
  }
  localStorage.removeItem(LEGACY_LAST_ACTIVE_PATH_KEY);
};
