import { BackendError } from '../../../backend/client';
import type { RunCommand } from '../../../backend/hooks';
import type { EventItem } from '../../../backend/protocol.gen';
import type { MessageSearchParams, SearchContext } from './useMessageSearch';
import type { SearchEvent } from './searchIndex';

export type ServerHit = { rank: number; result: SearchEvent; context?: Partial<SearchContext> };
export type ServerSearchPage = {
  count?: number;
  next_batch?: string;
  highlights?: string[];
  results?: ServerHit[];
};

export const PUBLIC_SEARCH_LIMIT = 20;

const words = (text: string): string[] => text.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

const currentSearchHit = async (
  hit: ServerHit,
  readMessage: (roomId: string, eventId: string) => Promise<EventItem>,
  term: string
): Promise<{ hit: ServerHit; highlights?: string[] } | undefined> => {
  const { result } = hit;
  if (result.unsigned?.redacted_because) return undefined;
  const relation = result.content['m.relates_to'];
  const replaces =
    result.type === 'm.room.message' &&
    relation?.rel_type === 'm.replace' &&
    typeof relation.event_id === 'string';
  const eventId: string = replaces ? relation.event_id : result.event_id;
  const message = await readMessage(result.room_id, eventId).catch((error: unknown) => {
    if (error instanceof BackendError && error.matrix?.status === 404) return undefined;
    throw error;
  });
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
    const folded = fold(text);
    const tokens = new Set(words(folded));
    if (
      highlights.length === 0 ||
      !highlights.every((word) => {
        const token = fold(word);
        return (
          tokens.has(token) ||
          (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u.test(word) &&
            folded.includes(token))
        );
      })
    )
      return undefined;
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
  includeProfile = true
) {
  const ignored = new Set(params.ignoredSenders);
  const messages = new Map<string, Promise<EventItem>>();
  const seen = new Set<string>();
  const cursors = new Set<string>();
  const readMessage = (roomId: string, eventId: string) => {
    const known = messages.get(eventId);
    if (known) return known;
    const read = command('event.item', { roomId, eventId, fresh: true });
    messages.set(eventId, read);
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
    const page = await fetchPublicSearchPage(
      command,
      params,
      PUBLIC_SEARCH_LIMIT,
      next,
      signal,
      includeProfile
    );
    next = page.next_batch;
    const candidates = (page.results ?? []).filter(({ result }) => !ignored.has(result.sender));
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
    };
  } while (next);
}

export const readPublicSearchPage = async (
  command: RunCommand,
  params: PublicSearchParams,
  cursor?: string,
  signal?: AbortSignal
): Promise<ServerSearchPage> => {
  const results: ServerHit[] = [];
  const highlights = new Set<string>();
  let next: string | undefined;
  let count: number | undefined;
  // An empty filtered page still has a server cursor. Keep consuming pages
  // until there is a page of visible hits or the server has no more.
  // eslint-disable-next-line no-restricted-syntax
  for await (const page of filteredPages(command, params, cursor, signal)) {
    results.push(...page.results);
    page.highlights?.forEach((word) => highlights.add(word));
    count ??= page.count;
    next = page.next_batch;
    if (results.length >= PUBLIC_SEARCH_LIMIT) break;
  }
  return { results, next_batch: next, highlights: [...highlights], count };
};

export const countPublicSearch = async (
  command: RunCommand,
  params: PublicSearchParams,
  signal?: AbortSignal
): Promise<number> => {
  // Some servers count before applying not_senders. The search can show its
  // first page independently while we count the filtered hits.
  const ids = new Set<string>();
  // eslint-disable-next-line no-restricted-syntax
  for await (const page of filteredPages(command, params, undefined, signal, false)) {
    page.results.forEach(({ result }) => ids.add(result.event_id));
  }
  return ids.size;
};
