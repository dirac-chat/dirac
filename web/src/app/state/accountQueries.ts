import type { QueryClient } from '@tanstack/react-query';

const keyMentionsAccount = (part: unknown, account: string): boolean => {
  if (part === account) return true;
  if (Array.isArray(part)) return part.some((item) => keyMentionsAccount(item, account));
  return false;
};

/**
 * Drops every query of `account` from the page's query cache: each names the
 * account directly in its key (`[account, roomId, eventId, 'event.raw']`,
 * `['inbox-notifications', account, ...]`) or nested inside its view
 * (`['kept-read', [account, ...], revision]`).
 */
export const dropAccountQueries = (client: QueryClient, account: string): void => {
  client.removeQueries({ predicate: (query) => keyMentionsAccount(query.queryKey, account) });
};
