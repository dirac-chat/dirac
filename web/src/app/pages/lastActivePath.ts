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
