import { useCallback, useMemo, useSyncExternalStore } from 'react';

/*
 * The accounts that do not notify on this device: chosen here and kept here,
 * each with a key of its own that goes with the account.
 */

const storeKey = (account: string): string => `quietAccount${account}`;

const listeners = new Set<() => void>();

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
};

/** Those the device could not keep: they stay quiet until the page goes. */
const held = new Set<string>();

/** Whether the account stays quiet on this device. */
export const isQuietAccount = (account: string): boolean => {
  if (held.has(account)) return true;
  try {
    return localStorage.getItem(storeKey(account)) === 'true';
  } catch {
    return false;
  }
};

/** Whether an account is quiet only until the page goes, as the device could not keep it. */
export const isQuietForNow = (account: string): boolean => held.has(account);

export const setQuietAccount = (account: string, quiet: boolean): void => {
  held.delete(account);
  try {
    if (quiet) localStorage.setItem(storeKey(account), 'true');
    else localStorage.removeItem(storeKey(account));
  } catch {
    if (quiet) held.add(account);
  }
  listeners.forEach((listener) => listener());
};

/** Those of the accounts that stay quiet on this device; the same set while they stay the same. */
export const useQuietAccounts = (accounts: readonly string[]): ReadonlySet<string> => {
  const names = accounts.join('\n');
  const snapshot = useCallback(
    () => names.split('\n').filter(Boolean).filter(isQuietAccount).join('\n'),
    [names]
  );
  const quiet = useSyncExternalStore(subscribe, snapshot, snapshot);
  return useMemo(() => new Set(quiet.split('\n').filter(Boolean)), [quiet]);
};
