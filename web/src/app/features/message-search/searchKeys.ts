import type { QueryClient } from '@tanstack/react-query';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { dropPlaces } from './searchPlace';
import { dropUnsentSearches } from './unsentSearch';
import { dropStores } from '../room/side-search/resultStore';

/**
 * Keys of the search's queries. The app has one query cache for all its
 * accounts, so each key names the account and its login, `slot`, which is
 * never reused: one account's results never show in another's search, nor
 * a former login's in a new one.
 */
export const searchKey = (account: string, ...params: unknown[]) => ['search', account, ...params];

export const searchCountKey = (account: string, ...params: unknown[]) => [
  'search-count',
  account,
  ...params,
];

/**
 * Forgets what an account's searches found, for when it is removed: with
 * `slot`, only what that login found.
 */
export const dropSearchCache = (client: QueryClient, account: string, slot?: string): void => {
  const login = slot === undefined ? [] : [slot];
  client.removeQueries({ queryKey: searchKey(account, ...login) });
  dropPlaces(account, slot);
  dropStores(account, slot);
  dropUnsentSearches(account);
  client.removeQueries({ queryKey: searchCountKey(account, ...login) });
};

/**
 * Forgets what a login's searches found once it is no longer among
 * `accounts`, as when another tab removed it; `accounts` is read again each
 * time `subscribe` calls back.
 */
export const dropSearchesOfLoginsGone = (
  client: QueryClient,
  accounts: () => readonly AccountSummary[],
  subscribe: (listener: () => void) => () => void
): (() => void) => {
  let known = new Map<string, string>();
  const check = () => {
    const now = new Map<string, string>();
    accounts().forEach((summary) => {
      if (summary.phase !== 'pending') now.set(summary.slot, summary.account);
    });
    known.forEach((account, slot) => {
      if (now.get(slot) !== account) dropSearchCache(client, account, slot);
    });
    known = now;
  };
  check();
  return subscribe(check);
};
