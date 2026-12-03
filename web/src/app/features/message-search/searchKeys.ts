import type { QueryClient } from '@tanstack/react-query';

/**
 * Keys of the search's queries. The app has one query cache for all its
 * accounts, so each key names the account: one account's results never show
 * in another's search.
 */
export const searchKey = (account: string, ...params: unknown[]) => ['search', account, ...params];

export const searchCountKey = (account: string, ...params: unknown[]) => [
  'search-count',
  account,
  ...params,
];

/** Forgets what an account's searches found, for when it is removed. */
export const dropSearchCache = (client: QueryClient, account: string): void => {
  client.removeQueries({ queryKey: searchKey(account) });
  client.removeQueries({ queryKey: searchCountKey(account) });
};
