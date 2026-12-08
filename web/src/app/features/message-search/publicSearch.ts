import { BackendError } from '../../../backend/client';
import type { RunCommand } from '../../../backend/hooks';
import type { EventItem } from '../../../backend/protocol.gen';
import type {
  MessageSearchParams,
  ResultGroup,
  ResultItem,
  SearchContext,
} from './useMessageSearch';
import type { SearchEvent } from './searchIndex';

export type ServerHit = {
  rank: number;
  result: SearchEvent;
  context?: Partial<SearchContext>;
  /** The edit whose text the hit shows, once checked. */
  editId?: string;
  /** Shows the text of a latest edit not known by its ID. */
  edited?: boolean;
};
export type ServerSearchPage = {
  count?: number;
  next_batch?: string;
  highlights?: string[];
  results?: ServerHit[];
  /** Per room, the change of its events from which its hits were checked. */
  since?: Record<string, number>;
};

/**
 * Follows the changes of rooms a search reads (`eventChanges`): `open`
 * starts following, `seq` is the latest change seen, `since` the events
 * changed after one, and `release` lets them go after a while.
 */
export type ChangeWatch = {
  open: (roomIds: string[]) => Promise<void>;
  seq: (roomId: string) => number;
  since: (roomId: string, seq: number) => Set<string> | 'all';
  release: () => void;
};

/** How often a failed look-up of a hit is tried again, and after how long. */
const LOOKUP_RETRIES = [500, 1_500];
/** The longest wait for a look-up a homeserver asks to slow down. */
const LOOKUP_MAX_WAIT_MS = 5_000;

const wait = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

export const PUBLIC_SEARCH_LIMIT = 20;

const words = (text: string): string[] => text.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** A word without the English endings a homeserver's search takes off. */
const stem = (word: string): string => word.replace(/(?:ing|ed|es|s|ly)$/u, '') || word;

/**
 * Whether a message's current text still matches what was searched, as
 * near as can be told from here to the homeserver's own search: every word,
 * in any form a common English ending makes of it, and a quoted phrase as
 * the words in that order. Text in scripts written without spaces matches
 * anywhere.
 */
export const currentTextMatches = (text: string, term: string): boolean => {
  const folded = fold(text);
  const tokens = words(folded);
  const stems = new Set(tokens.map(stem));
  const unspaced = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
  const wordMatches = (word: string) => {
    const token = fold(word);
    return (
      stems.has(stem(token)) ||
      tokens.some((candidate) => candidate.startsWith(token)) ||
      (unspaced.test(word) && folded.includes(token))
    );
  };
  const phrases = [...term.matchAll(/"([^"]+)"/gu)].map((match) => words(fold(match[1])));
  const phraseMatches = (phrase: string[]) =>
    phrase.length === 0 ||
    tokens.some((_, start) =>
      phrase.every((word, i) => {
        const token = tokens[start + i];
        return token !== undefined && (token === word || stem(token) === stem(word));
      })
    );
  return words(term).every(wordMatches) && phrases.every(phraseMatches);
};

/**
 * The hit as its message reads now, or nothing where it no longer matches.
 * A look-up that keeps failing leaves the hit as the homeserver gave it,
 * unless it is known to have changed since (`changed`): then it stays
 * hidden, as what it said may be deleted.
 */
const currentSearchHit = async (
  hit: ServerHit,
  readMessage: (roomId: string, eventId: string) => Promise<EventItem>,
  term: string,
  changed = false
): Promise<{ hit: ServerHit; highlights?: string[] } | undefined> => {
  const { result } = hit;
  if (result.unsigned?.redacted_because) return undefined;
  const relation = result.content['m.relates_to'];
  const replaces =
    result.type === 'm.room.message' &&
    relation?.rel_type === 'm.replace' &&
    typeof relation.event_id === 'string';
  const eventId: string = replaces ? relation.event_id : result.event_id;
  // A look-up that fails for a while is tried again; one that keeps
  // failing leaves the hit as the homeserver gave it, as the released app
  // showed every hit, rather than failing the page.
  let message: EventItem | undefined;
  for (let attempt = 0; ; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      message = await readMessage(result.room_id, eventId);
      break;
    } catch (error) {
      if (error instanceof BackendError && error.matrix?.status === 404) return undefined;
      if (attempt >= LOOKUP_RETRIES.length) return changed ? undefined : { hit };
      const asked = error instanceof BackendError ? error.matrix?.retryAfterMs : undefined;
      // eslint-disable-next-line no-await-in-loop
      await wait(Math.min(LOOKUP_MAX_WAIT_MS, Math.max(asked ?? 0, LOOKUP_RETRIES[attempt])));
    }
  }
  if (!message || message.body.t === 'redacted' || message.sender !== result.sender) {
    return undefined;
  }
  if (message.body.t !== 'message' || (!replaces && !message.edited)) return { hit };

  const content = { ...message.body.content };
  const indexed = replaces ? result.content['m.new_content'] : result.content;
  const highlights = words(term);
  if (content.body !== indexed?.body || content.filename !== indexed?.filename) {
    const text = [content.body, content.filename]
      .filter((value): value is string => typeof value === 'string')
      .join(' ');
    if (highlights.length === 0 || !currentTextMatches(text, term)) return undefined;
  }
  let originalRelation = relation;
  if (replaces) {
    originalRelation = message.inReplyTo
      ? { 'm.in_reply_to': { event_id: message.inReplyTo.eventId } }
      : undefined;
    if (message.threadRoot) {
      originalRelation = {
        rel_type: 'm.thread',
        event_id: message.threadRoot,
        ...originalRelation,
      };
    }
  }
  if (originalRelation) content['m.relates_to'] = originalRelation;
  return {
    hit: {
      ...hit,
      result: { ...result, event_id: eventId, origin_server_ts: message.ts, content },
      ...(replaces ? { editId: result.event_id } : { edited: true }),
    },
    highlights,
  };
};

type PublicSearchParams = Pick<MessageSearchParams, 'rooms' | 'senders' | 'term' | 'order'> & {
  ignoredSenders?: string[];
};

export const fetchPublicSearchPage = async (
  command: RunCommand,
  { rooms, senders, term, order, ignoredSenders }: PublicSearchParams,
  limit: number,
  cursor?: string,
  signal?: AbortSignal,
  includeProfile = true
): Promise<ServerSearchPage> => {
  signal?.throwIfAborted();
  const response = (await command('raw.request', {
    method: 'POST',
    path: '/_matrix/client/v3/search',
    query: cursor ? [['next_batch', cursor]] : undefined,
    body: {
      search_categories: {
        room_events: {
          event_context: { before_limit: 0, after_limit: 0, include_profile: includeProfile },
          filter: {
            limit,
            rooms,
            ...(senders ? { senders } : {}),
            ...(ignoredSenders?.length ? { not_senders: ignoredSenders } : {}),
          },
          include_state: false,
          order_by: order ?? 'recent',
          search_term: term ?? '',
        },
      },
    },
  })) as { search_categories?: { room_events?: ServerSearchPage } } | undefined;
  signal?.throwIfAborted();
  return response?.search_categories?.room_events ?? {};
};

async function* filteredPages(
  command: RunCommand,
  params: PublicSearchParams,
  cursor?: string,
  signal?: AbortSignal,
  watch?: ChangeWatch
) {
  const ignored = new Set(params.ignoredSenders);
  const messages = new Map<string, Promise<EventItem>>();
  const since: Record<string, number> = {};
  const seen = new Set<string>();
  const cursors = new Set<string>();
  const readMessage = (roomId: string, eventId: string) => {
    const known = messages.get(eventId);
    if (known) return known;
    const read = command('event.item', { roomId, eventId, fresh: true });
    messages.set(eventId, read);
    // A failed look-up is asked again when it is tried again.
    read.catch(() => {
      if (messages.get(eventId) === read) messages.delete(eventId);
    });
    return read;
  };
  let next = cursor;
  do {
    if (next) {
      if (cursors.has(next)) throw new Error('The homeserver repeated a search page.');
      cursors.add(next);
    }
    // The next page depends on the continuation the previous page returned.
    // eslint-disable-next-line no-await-in-loop
    const page = await fetchPublicSearchPage(command, params, PUBLIC_SEARCH_LIMIT, next, signal);
    next = page.next_batch;
    const candidates = (page.results ?? []).filter(({ result }) => !ignored.has(result.sender));
    // Changes are followed from before the hits are looked up, so that one
    // that comes while the page is checked and shown is not lost.
    if (watch) {
      const roomIds = [...new Set(candidates.map(({ result }) => result.room_id))];
      // eslint-disable-next-line no-await-in-loop
      await watch.open(roomIds);
      roomIds.forEach((roomId) => {
        since[roomId] ??= watch.seq(roomId);
      });
    }
    const results: ServerHit[] = [];
    const highlights = new Set(page.highlights);
    for (let i = 0; i < candidates.length; i += 5) {
      signal?.throwIfAborted();
      // Check a few hits at a time to limit requests in flight to the homeserver.
      // eslint-disable-next-line no-await-in-loop
      const current = await Promise.all(
        candidates
          .slice(i, i + 5)
          .map((hit) => currentSearchHit(hit, readMessage, params.term ?? ''))
      );
      current.forEach((match) => {
        if (!match || seen.has(match.hit.result.event_id)) return;
        seen.add(match.hit.result.event_id);
        results.push(match.hit);
        match.highlights?.forEach((word) => highlights.add(word));
      });
    }
    messages.clear();
    yield {
      ...page,
      highlights: [...highlights],
      results,
      since: { ...since },
    };
  } while (next);
}

export const readPublicSearchPage = async (
  command: RunCommand,
  params: PublicSearchParams,
  cursor?: string,
  signal?: AbortSignal,
  watch?: ChangeWatch
): Promise<ServerSearchPage> => {
  const results: ServerHit[] = [];
  const highlights = new Set<string>();
  let next: string | undefined;
  let count: number | undefined;
  let since: Record<string, number> = {};
  // An empty filtered page still has a server cursor. Keep consuming pages
  // until there is a page of visible hits or the server has no more.
  // eslint-disable-next-line no-restricted-syntax
  for await (const page of filteredPages(command, params, cursor, signal, watch)) {
    results.push(...page.results);
    page.highlights?.forEach((word) => highlights.add(word));
    count ??= page.count;
    next = page.next_batch;
    since = page.since;
    if (results.length >= PUBLIC_SEARCH_LIMIT) break;
  }
  return { results, next_batch: next, highlights: [...highlights], count, since };
};

/**
 * Checks again the results `changed` names, as `readPublicSearchPage` did:
 * one deleted, or edited so that it no longer matches, leaves; the rest
 * read as they do now.
 */
export const recheckPublicHits = async (
  command: RunCommand,
  groups: ResultGroup[],
  changed: (item: ResultItem, roomId: string) => boolean,
  term: string
): Promise<ResultGroup[]> => {
  const readMessage = (roomId: string, eventId: string) =>
    command('event.item', { roomId, eventId, fresh: true });
  const checked = await Promise.all(
    groups.map(async (group) => {
      const items = await Promise.all(
        group.items.map(async (item): Promise<ResultItem | undefined> => {
          if (!changed(item, group.roomId)) return item;
          const again = await currentSearchHit(
            { rank: item.rank, result: item.event, context: item.context },
            readMessage,
            term,
            true
          );
          if (!again) return undefined;
          const { editId, edited } = again.hit;
          return {
            ...item,
            event: again.hit.result,
            editId: editId ?? item.editId,
            edited: edited ?? item.edited,
          };
        })
      );
      return {
        ...group,
        items: items.filter((item): item is ResultItem => item !== undefined),
      };
    })
  );
  return checked.filter(({ items }) => items.length > 0);
};
