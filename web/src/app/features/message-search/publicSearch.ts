import type { RunCommand } from '../../../backend/hooks';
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
  const cursors = new Set<string>();
  let next = cursor;
  do {
    if (next) {
      if (cursors.has(next)) throw new Error('The homeserver repeated a search page.');
      cursors.add(next);
    }
    const page = await fetchPublicSearchPage(
      command,
      params,
      PUBLIC_SEARCH_LIMIT,
      next,
      signal,
      includeProfile
    );
    next = page.next_batch;
    yield {
      ...page,
      results: (page.results ?? []).filter(({ result }) => !ignored.has(result.sender)),
    };
  } while (next);
}

export const readPublicSearchPage = async (
  command: RunCommand,
  params: PublicSearchParams,
  cursor?: string,
  signal?: AbortSignal
): Promise<ServerSearchPage> => {
  if (!params.ignoredSenders?.length) {
    return fetchPublicSearchPage(command, params, PUBLIC_SEARCH_LIMIT, cursor, signal);
  }
  const results: ServerHit[] = [];
  const highlights = new Set<string>();
  let next: string | undefined;
  // An empty filtered page still has a server cursor. Keep consuming pages
  // until there is a page of visible hits or the server has no more.
  for await (const page of filteredPages(command, params, cursor, signal)) {
    results.push(...page.results);
    page.highlights?.forEach((word) => highlights.add(word));
    next = page.next_batch;
    if (results.length >= PUBLIC_SEARCH_LIMIT) break;
  }
  return { results, next_batch: next, highlights: [...highlights] };
};

export const countPublicSearch = async (
  command: RunCommand,
  params: PublicSearchParams,
  signal?: AbortSignal
): Promise<number> => {
  // Some servers count before applying not_senders. The search can show its
  // first page independently while we count the filtered hits.
  const ids = new Set<string>();
  for await (const page of filteredPages(command, params, undefined, signal, false)) {
    page.results.forEach(({ result }) => ids.add(result.event_id));
  }
  return ids.size;
};
