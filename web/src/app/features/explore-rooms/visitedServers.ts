import { useSyncExternalStore } from 'react';

const NONE: readonly string[] = [];
const visited = new Map<string, readonly string[]>();
const listeners = new Set<() => void>();

const set = (account: string, servers: readonly string[]) => {
  visited.set(account, servers);
  listeners.forEach((listener) => listener());
};

const of = (account: string): readonly string[] => visited.get(account) ?? NONE;

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const visitServer = (account: string, server: string): void => {
  if (!of(account).includes(server)) set(account, [...of(account), server]);
};

export const forgetServer = (account: string, server: string): void => {
  if (of(account).includes(server)) {
    set(
      account,
      of(account).filter((one) => one !== server)
    );
  }
};

/** The servers an account only came to, by an address or a profile, until the app closes. */
export const useVisitedServers = (account: string): readonly string[] =>
  useSyncExternalStore(subscribe, () => of(account));
