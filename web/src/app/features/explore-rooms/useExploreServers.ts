import { useCallback, useSyncExternalStore } from 'react';
import { useAccount } from '../../../backend/hooks';
import { isServerName } from '../../utils/serverName';

/*
 * The servers an account added to Explore Rooms, in the order they were
 * added. For now they are kept on this device. They belong with the account's
 * settings, as the list `exploreServers`, on all its devices: once those can
 * hold it, what reads and writes here changes, and nothing outside this file.
 */

const NONE: readonly string[] = [];
const keyOf = (account: string) => `exploreServers${account}`;

const listeners = new Set<() => void>();
const lists = new Map<string, { stored: string | null; servers: readonly string[] }>();

const parse = (stored: string | null): readonly string[] => {
  try {
    const list: unknown = JSON.parse(stored ?? '[]');
    return Array.isArray(list) ? [...new Set(list.filter(isServerName))] : NONE;
  } catch {
    return NONE;
  }
};

/** The same list for as long as what is stored is the same. */
const read = (account: string): readonly string[] => {
  const last = lists.get(account);
  let stored: string | null;
  try {
    stored = window.localStorage.getItem(keyOf(account));
  } catch {
    return last?.servers ?? NONE;
  }
  if (last && last.stored === stored) return last.servers;
  const servers = parse(stored);
  lists.set(account, { stored, servers });
  return servers;
};

const write = (account: string, servers: readonly string[]) => {
  const stored = JSON.stringify(servers);
  try {
    window.localStorage.setItem(keyOf(account), stored);
    lists.set(account, { stored, servers });
  } catch {
    // Without storage the list lasts until the app closes.
    lists.set(account, { stored: null, servers });
  }
  listeners.forEach((listener) => listener());
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  // Another tab or window of the app changed it.
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
};

export type ExploreServers = {
  servers: readonly string[];
  add: (server: string) => void;
  remove: (server: string) => void;
};

export const useExploreServers = (): ExploreServers => {
  const account = useAccount();
  const servers = useSyncExternalStore(subscribe, () => read(account));
  const add = useCallback(
    (server: string) => {
      const now = read(account);
      if (!now.includes(server)) write(account, [...now, server]);
    },
    [account]
  );
  const remove = useCallback(
    (server: string) => {
      const now = read(account);
      if (now.includes(server)) {
        write(
          account,
          now.filter((one) => one !== server)
        );
      }
    },
    [account]
  );
  return { servers, add, remove };
};
