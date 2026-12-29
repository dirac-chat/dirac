import type { RoomSummary } from './protocol.gen';

/**
 * A backend that starts lists its rooms before it has counted their unread
 * messages, or read what it knew of them: such a row says so (`uncounted`), and
 * the rest of its count is empty, or a guess, and no answer. The count that shows, of the list kept from an
 * earlier run or of the backend before this one, stays until there is one. All
 * else in the row is taken as it comes.
 */
export const keepCount = (held: RoomSummary | undefined, incoming: RoomSummary): RoomSummary => {
  if (!held || !incoming.unread?.uncounted) return incoming;
  if (held.membership !== incoming.membership) return incoming;
  // What mutes a room is known without its count, and then nothing shows.
  if (incoming.unread.muted) return incoming;
  return { ...incoming, unread: { ...held.unread, provisional: true, uncounted: true } };
};
