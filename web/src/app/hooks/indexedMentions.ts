import type { SearchPage, SearchParams } from '../../backend/protocol.gen';

/** A mention found, as the recent mentions list keeps it. */
export type MentionPointer = { eventId: string; originServerTs: number };

/**
 * The searches of the backend's index that find a room's mentions of this
 * account: by its `m.mentions` or its ID, and by each of its names.
 */
export const mentionSearches = (roomId: string, names: string[]): Array<Partial<SearchParams>> => [
  { rooms: [roomId], mentionsMe: true },
  ...names.filter((name) => name.trim()).map((name) => ({ rooms: [roomId], terms: name })),
];

/**
 * Reads the next page of each search not yet at its end. `cursors` holds
 * where each goes on (`null` once at its end) and is updated. What the
 * index finds is checked again with `matches`, as the live scan checks it,
 * and the account's own messages are left out.
 */
export const nextIndexedMentions = async (
  searches: Array<Partial<SearchParams>>,
  cursors: Array<string | null | undefined>,
  run: (params: SearchParams) => Promise<SearchPage>,
  userId: string,
  matches: (content: Record<string, unknown>) => boolean,
  limit: number
): Promise<{ found: MentionPointer[]; hasMore: boolean }> => {
  const found: MentionPointer[] = [];
  const pages = await Promise.all(
    searches.map((search, i) =>
      cursors[i] === null
        ? undefined
        : run({
            ...search,
            rooms: search.rooms ?? [],
            order: 'newest',
            limit,
            cursor: cursors[i] ?? undefined,
          } as SearchParams)
    )
  );
  pages.forEach((page, i) => {
    if (!page) return;
    // eslint-disable-next-line no-param-reassign
    cursors[i] = page.next ?? null;
    page.results.forEach(({ event }) => {
      const {
        event_id: eventId,
        origin_server_ts: ts,
        sender,
        content,
      } = event as {
        event_id?: string;
        origin_server_ts?: number;
        sender?: string;
        content?: Record<string, unknown>;
      };
      if (!eventId || sender === userId || !content || !matches(content)) return;
      found.push({ eventId, originServerTs: ts ?? 0 });
    });
  });
  return { found, hasMore: cursors.some((cursor) => cursor !== null) };
};
