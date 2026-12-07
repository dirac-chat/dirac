import { useCallback } from 'react';
import { useCommand } from '../../../backend/hooks';
import type {
  JsonValue,
  ReactionCount,
  SearchFilter,
  SearchHit,
  SearchOrder,
} from '../../../backend/protocol.gen';
import {
  SearchEvent,
  ReactionSearchFilter,
  hasKinds,
  reactionPredicates,
  useSearchIndexEnabled,
  StaleSearchReply,
  stampHolds,
  useSearchIndexStateRef,
} from './searchIndex';
import { withStoredProfiles } from './searchProfiles';

/** The orders a search can be asked for. */
export const SearchOrderBy = { Recent: 'recent', Rank: 'rank' } as const;

export type SearchProfile = { displayname?: string; avatar_url?: string };
export type SearchContext = {
  events_before: SearchEvent[];
  events_after: SearchEvent[];
  /** The senders of the result and its context, as the homeserver knows them. */
  profile_info: Record<string, SearchProfile>;
};

type ServerResult = { rank: number; result: SearchEvent; context?: Partial<SearchContext> };
type ServerResponse = {
  search_categories?: {
    room_events?: {
      count?: number;
      next_batch?: string;
      highlights?: string[];
      results?: ServerResult[];
    };
  };
};

export type ResultItem = {
  rank: number;
  event: SearchEvent;
  context: SearchContext;
  /** From the device's own index: the reactions it counted, and the latest edit. */
  indexed?: { reactions: ReactionCount[]; editedBy?: string };
};

export type ResultGroup = {
  roomId: string;
  items: ResultItem[];
};

export type SearchResult = {
  nextToken?: string;
  highlights: string[];
  groups: ResultGroup[];
  totalCount?: number;
};

const parseSearchCount = (result: ServerResponse): number | undefined => {
  const roomEvents = result.search_categories?.room_events;
  return typeof roomEvents?.count === 'number' ? roomEvents.count : undefined;
};

const groupSearchResult = (results: ServerResult[]): ResultGroup[] => {
  const groups: ResultGroup[] = [];

  results.forEach((item) => {
    const roomId = item.result.room_id;
    const resultItem: ResultItem = {
      rank: item.rank,
      event: item.result,
      context: {
        events_before: item.context?.events_before ?? [],
        events_after: item.context?.events_after ?? [],
        profile_info: item.context?.profile_info ?? {},
      },
    };

    const lastAddedGroup: ResultGroup | undefined = groups[groups.length - 1];
    if (lastAddedGroup && roomId === lastAddedGroup.roomId) {
      lastAddedGroup.items.push(resultItem);
      return;
    }
    groups.push({
      roomId,
      items: [resultItem],
    });
  });

  return groups;
};

export const parseSearchResult = (result: ServerResponse): SearchResult => {
  const roomEvents = result.search_categories?.room_events;

  const searchResult: SearchResult = {
    nextToken: roomEvents?.next_batch,
    highlights: roomEvents?.highlights ?? [],
    groups: groupSearchResult(roomEvents?.results ?? []),
    totalCount: parseSearchCount(result),
  };

  return searchResult;
};

function hitToResultItem(hit: SearchHit): ResultItem {
  return {
    rank: 0,
    event: hit.event as unknown as SearchEvent,
    indexed: { reactions: hit.reactions, editedBy: hit.editedBy },
    context: {
      events_before: [],
      events_after: [],
      profile_info: {},
    },
  };
}

function groupLocalResults(hits: SearchHit[]): ResultGroup[] {
  const groups: ResultGroup[] = [];

  hits.forEach((hit) => {
    const item = hitToResultItem(hit);
    const lastGroup = groups[groups.length - 1];
    if (lastGroup && lastGroup.roomId === item.event.room_id) {
      lastGroup.items.push(item);
    } else {
      groups.push({ roomId: item.event.room_id, items: [item] });
    }
  });

  return groups;
}

export type MessageSearchParams = {
  kind: 'unencrypted' | 'encrypted';
  term?: string;
  order?: string;
  rooms: string[];
  senders?: string[];
  mentionedUserIds?: string[];
  domains?: string[];
  reactions?: ReactionSearchFilter;
  mentionedUser?: boolean;
  mentionedRoom?: boolean;
  hasTypes?: string[];
  afterTs?: number;
  beforeTs?: number;
};

export const SearchOrderOldest = 'oldest';

/** The search page's filters as the backend's index takes them. */
export const indexFilter = (params: MessageSearchParams): SearchFilter => ({
  rooms: params.rooms,
  terms: params.term ?? '',
  ...(params.senders?.length ? { senders: params.senders } : {}),
  ...(params.mentionedUser ? { mentionsMe: true } : {}),
  ...(params.mentionedRoom ? { mentionsRoom: true } : {}),
  ...(params.mentionedUserIds?.length ? { mentioned: params.mentionedUserIds } : {}),
  ...(params.domains?.length ? { domains: params.domains } : {}),
  ...(params.hasTypes?.length ? { has: hasKinds(params.hasTypes) } : {}),
  ...(params.reactions?.predicates.length
    ? { reactions: reactionPredicates(params.reactions) }
    : {}),
  ...(typeof params.afterTs === 'number' ? { after: params.afterTs } : {}),
  ...(typeof params.beforeTs === 'number' ? { before: params.beforeTs } : {}),
});

const indexOrder = (order?: string): SearchOrder => {
  if (order === SearchOrderBy.Rank) return 'rank';
  if (order === SearchOrderOldest) return 'oldest';
  return 'newest';
};

export const useMessageSearch = (params: MessageSearchParams) => {
  const command = useCommand();
  const indexState = useSearchIndexStateRef();
  const {
    kind,
    term,
    order,
    rooms,
    senders,
    mentionedUserIds,
    domains,
    reactions,
    mentionedUser,
    mentionedRoom,
    hasTypes,
    afterTs,
    beforeTs,
  } = params;
  const encryptedSearchIndex = useSearchIndexEnabled();
  const hasEncryptedFilters =
    !!mentionedUser ||
    !!mentionedRoom ||
    !!(senders && senders.length > 0) ||
    !!(mentionedUserIds && mentionedUserIds.length > 0) ||
    !!(domains && domains.length > 0) ||
    !!(reactions && reactions.predicates.length > 0) ||
    !!(hasTypes && hasTypes.length > 0) ||
    typeof afterTs === 'number' ||
    typeof beforeTs === 'number';

  const searchMessages = useCallback(
    async (nextBatch?: string, signal?: AbortSignal) => {
      if (
        rooms.length === 0 ||
        (kind === 'unencrypted' && !term) ||
        (kind === 'encrypted' && !term && !hasEncryptedFilters)
      )
        return {
          highlights: [],
          groups: [],
        };
      const limit = 20;

      if (kind === 'unencrypted') {
        const requestBody = {
          search_categories: {
            room_events: {
              event_context: {
                before_limit: 0,
                after_limit: 0,
                // The names and avatars the results are shown with.
                include_profile: true,
              },
              filter: {
                limit,
                rooms,
                ...(senders ? { senders } : {}),
              },
              include_state: false,
              order_by: order ?? SearchOrderBy.Recent,
              search_term: term ?? '',
            },
          },
        };

        const response = await command('raw.request', {
          method: 'POST',
          path: '/_matrix/client/v3/search',
          query: nextBatch ? [['next_batch', nextBatch]] : undefined,
          body: requestBody as JsonValue,
        });
        const result = parseSearchResult((response ?? {}) as ServerResponse);
        result.groups = await withStoredProfiles(command, result.groups);
        signal?.throwIfAborted();
        return result;
      }

      if (!encryptedSearchIndex) {
        return {
          highlights: [],
          groups: [],
        };
      }

      const page = await command('search.messages', {
        ...indexFilter({
          kind,
          term,
          rooms,
          senders,
          mentionedUserIds,
          domains,
          reactions,
          mentionedUser,
          mentionedRoom,
          hasTypes,
          afterTs,
          beforeTs,
        }),
        order: indexOrder(order),
        limit,
        cursor: nextBatch,
      });
      signal?.throwIfAborted();
      // Read in another session of the index: what it may show is not known.
      if (!stampHolds(page.stamp, indexState.current)) throw new StaleSearchReply();
      const highlights = term ? term.split(/\s+/).filter((w) => w.length > 0) : [];
      const groups = await withStoredProfiles(command, groupLocalResults(page.results));
      signal?.throwIfAborted();
      return {
        nextToken: page.next,
        highlights,
        groups,
        totalCount: undefined,
      };
    },
    [
      kind,
      command,
      indexState,
      term,
      order,
      rooms,
      senders,
      mentionedUserIds,
      domains,
      reactions,
      mentionedUser,
      mentionedRoom,
      hasTypes,
      afterTs,
      beforeTs,
      hasEncryptedFilters,
      encryptedSearchIndex,
    ]
  );

  return searchMessages;
};

export const useMessageSearchCount = (params: MessageSearchParams) => {
  const command = useCommand();
  const indexState = useSearchIndexStateRef();
  const {
    kind,
    term,
    rooms,
    senders,
    mentionedUserIds,
    domains,
    reactions,
    mentionedUser,
    mentionedRoom,
    hasTypes,
    afterTs,
    beforeTs,
  } = params;
  const encryptedSearchIndex = useSearchIndexEnabled();
  const hasEncryptedFilters =
    !!mentionedUser ||
    !!mentionedRoom ||
    !!(senders && senders.length > 0) ||
    !!(mentionedUserIds && mentionedUserIds.length > 0) ||
    !!(domains && domains.length > 0) ||
    !!(reactions && reactions.predicates.length > 0) ||
    !!(hasTypes && hasTypes.length > 0) ||
    typeof afterTs === 'number' ||
    typeof beforeTs === 'number';

  const searchCount = useCallback(
    async (signal?: AbortSignal): Promise<number | null> => {
      if (
        rooms.length === 0 ||
        (kind === 'unencrypted' && !term) ||
        (kind === 'encrypted' && !term && !hasEncryptedFilters)
      ) {
        return null;
      }

      if (kind === 'unencrypted') return null;

      if (!encryptedSearchIndex) {
        return null;
      }

      const count = await command(
        'search.count',
        indexFilter({
          kind,
          term,
          rooms,
          senders,
          mentionedUserIds,
          domains,
          reactions,
          mentionedUser,
          mentionedRoom,
          hasTypes,
          afterTs,
          beforeTs,
        })
      );
      signal?.throwIfAborted();
      if (!stampHolds(count.stamp, indexState.current)) throw new StaleSearchReply();
      return count.count;
    },
    [
      rooms,
      command,
      indexState,
      kind,
      term,
      hasEncryptedFilters,
      senders,
      mentionedUserIds,
      domains,
      reactions,
      encryptedSearchIndex,
      mentionedUser,
      mentionedRoom,
      hasTypes,
      afterTs,
      beforeTs,
    ]
  );

  return searchCount;
};
