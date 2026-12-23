import type { SearchPage, SearchParams } from '../../backend/protocol.gen';
import { normalForm } from '../utils/unicode';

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
  limit: number,
  blockedSenders?: ReadonlySet<string>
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
      if (
        !eventId ||
        sender === userId ||
        (sender && blockedSenders?.has(sender)) ||
        !content ||
        !matches(content)
      ) {
        return;
      }
      found.push({ eventId, originServerTs: ts ?? 0 });
    });
  });
  return { found, hasMore: cursors.some((cursor) => cursor !== null) };
};

/**
 * Whether the index can look a name up: it holds words only, so a name of
 * punctuation or symbols alone has nothing to find it by (`has_word` in the
 * backend's index).
 */
export const searchableName = (name: string): boolean =>
  Array.from(normalForm(name, 'NFKC')).some((c) =>
    c.charCodeAt(0) < 128 ? /[A-Za-z0-9]/.test(c) : /[\p{L}\p{N}\p{M}]/u.test(c)
  );

/** Where the searches of a room's mentions are, and what waits to be shown. */
export type IndexedMentionsState = {
  cursors: Array<string | null | undefined>;
  /** When the oldest result of each search so far was sent: how far down it got. */
  reached: Array<number | undefined>;
  /** Found, but older than where a search that goes on has reached. */
  held: MentionPointer[];
};

export const emptyIndexedMentions = (): IndexedMentionsState => ({
  cursors: [],
  reached: [],
  held: [],
});

/**
 * The next mentions to show from several searches, newest first, with one
 * cutoff for them all: a mention is shown only once every search that goes
 * on has reached past it, so a later page never puts a newer one above what
 * is already shown. The rest waits in `held`.
 */
export const nextIndexedMentionsInOrder = async (
  searches: Array<Partial<SearchParams>>,
  state: IndexedMentionsState,
  run: (params: SearchParams) => Promise<SearchPage>,
  userId: string,
  matches: (content: Record<string, unknown>) => boolean,
  limit: number,
  blockedSenders?: ReadonlySet<string>
): Promise<{ found: MentionPointer[]; hasMore: boolean }> => {
  // How far down each search got; an empty page leaves it where it was,
  // as what comes after it is older still.
  const lowest = (cursorIndex: number) => (page: SearchPage) => {
    const last = page.results[page.results.length - 1]?.event as
      | { origin_server_ts?: number }
      | undefined;
    // eslint-disable-next-line no-param-reassign
    if (last?.origin_server_ts !== undefined) state.reached[cursorIndex] = last.origin_server_ts;
    return page;
  };
  const { found } = await nextIndexedMentions(
    searches,
    state.cursors,
    (params) => {
      const i = searches.findIndex(
        (search) => search.terms === params.terms && search.mentionsMe === params.mentionsMe
      );
      return run(params).then(lowest(i));
    },
    userId,
    matches,
    limit,
    blockedSenders
  );
  const byId = new Map<string, MentionPointer>();
  [...state.held, ...found].forEach((mention) => byId.set(mention.eventId, mention));
  const all = Array.from(byId.values()).sort((a, b) => b.originServerTs - a.originServerTs);
  const going = searches.map((_, i) => i).filter((i) => state.cursors[i] !== null);
  const cutoff =
    going.length === 0 ? -Infinity : Math.max(...going.map((i) => state.reached[i] ?? Infinity));
  // eslint-disable-next-line no-param-reassign
  state.held = all.filter((mention) => mention.originServerTs < cutoff);
  return {
    found: all.filter((mention) => mention.originServerTs >= cutoff),
    hasMore: going.length > 0 || state.held.length > 0,
  };
};
