import type { QueryClient } from '@tanstack/react-query';

/**
 * Drops every query of `account` from the page's query cache: each names the
 * account in its key (`[account, roomId, eventId, 'event.raw']`,
 * `['inbox-notifications', account, ...]`).
 */
export const dropAccountQueries = (client: QueryClient, account: string): void => {
  client.removeQueries({ predicate: (query) => query.queryKey.includes(account) });
};
