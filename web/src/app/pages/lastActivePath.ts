import { onSignInRecovered } from '../state/signIns';
import { copyLastPath } from './lastPathStore';
import { toCurrentAppPath } from './pathCompat';

const lastActivePathKey = (account: string): string => `last_active_path:${account}`;

/**
 * The stored address and the sign-in that left it. An address kept before
 * addresses named their sign-in is a bare path, and any sign-in's.
 */
const readStored = (account: string): { path: string; signIn?: string } | undefined => {
  const stored = localStorage.getItem(lastActivePathKey(account));
  if (!stored) return undefined;
  if (!stored.startsWith('{')) return { path: stored };
  try {
    const parsed = JSON.parse(stored) as { path?: unknown; signIn?: unknown };
    if (typeof parsed.path !== 'string') return undefined;
    return typeof parsed.signIn === 'string'
      ? { path: parsed.path, signIn: parsed.signIn }
      : { path: parsed.path };
  } catch {
    return undefined;
  }
};

export const setLastActivePath = (account: string, path: string, signIn?: string): void => {
  const key = lastActivePathKey(account);
  const stored = signIn === undefined ? path : JSON.stringify({ path, signIn });
  localStorage.setItem(key, stored);
  copyLastPath(key, stored);
};
/**
 * The account's last address, an old Direct or Inbox one mapped onto Home:
 * with `signIn`, only one that sign-in (or none named) left.
 */
export const getLastActivePath = (account: string, signIn?: string): string | undefined => {
  const stored = readStored(account);
  if (!stored) return undefined;
  if (signIn !== undefined && stored.signIn !== undefined && stored.signIn !== signIn)
    return undefined;
  return toCurrentAppPath(stored.path);
};
/**
 * Forgets the account's last address: with `signIn`, only one that sign-in
 * (or none named) left, never a later sign-in's of the same user.
 */
export const deleteLastActivePath = (account: string, signIn?: string): void => {
  const stored = readStored(account);
  if (signIn !== undefined && stored?.signIn !== undefined && stored.signIn !== signIn) return;
  localStorage.removeItem(lastActivePathKey(account));
  copyLastPath(lastActivePathKey(account), null);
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

onSignInRecovered(({ account, previous, signIn }) => {
  const saved = readStored(account);
  if (saved?.signIn && previous.includes(saved.signIn)) {
    setLastActivePath(account, saved.path, signIn);
  }
});
