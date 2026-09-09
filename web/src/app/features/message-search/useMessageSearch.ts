import {
  IEventWithRoomId,
  IResultContext,
  ISearchRequestBody,
  ISearchResponse,
  ISearchResult,
  SearchOrderBy,
} from 'matrix-js-sdk';
import { useCallback } from 'react';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { getMessageIndexClient } from '../message-index/MessageIndexClient';
import { storedMessageToEventWithRoomId } from '../message-index/storedEventMapper';
import type { ReactionSearchFilter, StoredMessage } from '../message-index/types';

export type ResultItem = {
  rank: number;
  event: IEventWithRoomId;
  context: IResultContext;
  storedMessage?: StoredMessage;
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

const parseSearchCount = (result: ISearchResponse): number | undefined => {
  const roomEvents = result.search_categories.room_events as { count?: number } | undefined;
  return typeof roomEvents?.count === 'number' ? roomEvents.count : undefined;
};

const groupSearchResult = (results: ISearchResult[]): ResultGroup[] => {
  const groups: ResultGroup[] = [];

  results.forEach((item) => {
    const roomId = item.result.room_id;
    const resultItem: ResultItem = {
      rank: item.rank,
      event: item.result,
      context: item.context,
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

const parseSearchResult = (result: ISearchResponse): SearchResult => {
  const roomEvents = result.search_categories.room_events;

  const searchResult: SearchResult = {
    nextToken: roomEvents?.next_batch,
    highlights: roomEvents?.highlights ?? [],
    groups: groupSearchResult(roomEvents?.results ?? []),
    totalCount: parseSearchCount(result),
  };

  return searchResult;
};

function storedMessageToResultItem(msg: StoredMessage): ResultItem {
  return {
    rank: 0,
    event: storedMessageToEventWithRoomId(msg),
    storedMessage: msg,
    context: {
      events_before: [],
      events_after: [],
      profile_info: {},
    },
  };
}

function groupLocalResults(results: StoredMessage[]): ResultGroup[] {
  const groups: ResultGroup[] = [];

  results.forEach((msg) => {
    const item = storedMessageToResultItem(msg);
    const lastGroup = groups[groups.length - 1];
    if (lastGroup && lastGroup.roomId === msg.room_id) {
      lastGroup.items.push(item);
    } else {
      groups.push({ roomId: msg.room_id, items: [item] });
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
export const useMessageSearch = (params: MessageSearchParams) => {
  const mx = useMatrixClient();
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
  const [encryptedSearchIndex] = useSetting(settingsAtom, 'encryptedSearchIndex');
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
        const requestBody: ISearchRequestBody = {
          search_categories: {
            room_events: {
              event_context: {
                before_limit: 0,
                after_limit: 0,
                include_profile: false,
              },
              filter: {
                limit,
                rooms,
                senders,
              },
              include_state: false,
              order_by: order as SearchOrderBy.Recent,
              search_term: term ?? '',
            },
          },
        };

        const r = await mx.search({
          body: requestBody,
          next_batch: nextBatch === '' ? undefined : nextBatch,
        });
        return parseSearchResult(r);
      }

      if (!encryptedSearchIndex) {
        return {
          highlights: [],
          groups: [],
        };
      }

      const client = getMessageIndexClient();
      const userId = mx.getUserId();
      if (!userId) {
        return {
          highlights: [],
          groups: [],
        };
      }
      if (!client.isInitialized()) {
        try {
          await client.init(userId);
        } catch {
          return {
            highlights: [],
            groups: [],
          };
        }
      }
      if (!client.isInitialized() || !client.isPersistentStorageAvailable()) {
        return {
          highlights: [],
          groups: [],
        };
      }

      const sanitizedQuery = term
        ? term
            .split(/\s+/)
            .filter((w) => w.length > 0)
            .map((w) => `"${w.replace(/"/g, '""')}"`)
            .join(' ')
        : undefined;

      if (term && !sanitizedQuery) {
        return {
          highlights: [],
          groups: [],
        };
      }

      const searchResult = await client.search(
        rooms,
        sanitizedQuery ?? '',
        order ?? SearchOrderBy.Recent,
        limit,
        nextBatch,
        senders,
        mentionedUser,
        mentionedRoom,
        mentionedUserIds,
        domains,
        hasTypes,
        reactions,
        afterTs,
        beforeTs,
        signal
      );

      const allLocalResults = searchResult?.results ?? [];
      const localHasMore = searchResult?.hasMore ?? false;
      const lastResult = searchResult?.results[searchResult.results.length - 1];

      let nextToken: string | undefined;
      if (localHasMore && lastResult) {
        if (order === SearchOrderBy.Rank && sanitizedQuery) {
          nextToken = String(
            (nextBatch ? parseInt(nextBatch, 10) : 0) + (searchResult?.results.length ?? 0)
          );
        } else {
          nextToken = JSON.stringify({
            ts: lastResult.origin_server_ts,
            eventId: lastResult.event_id,
          });
        }
      }

      const highlights = term ? term.split(/\s+/).filter((w) => w.length > 0) : [];
      return {
        nextToken,
        highlights,
        groups: groupLocalResults(allLocalResults),
        totalCount: undefined,
      };
    },
    [
      kind,
      mx,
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
  const mx = useMatrixClient();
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
  const [encryptedSearchIndex] = useSetting(settingsAtom, 'encryptedSearchIndex');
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

      const client = getMessageIndexClient();
      const userId = mx.getUserId();
      if (!userId) {
        return null;
      }
      if (!client.isInitialized()) {
        try {
          await client.init(userId);
        } catch {
          return null;
        }
      }
      if (!client.isInitialized() || !client.isPersistentStorageAvailable()) {
        return null;
      }

      const sanitizedQuery = term
        ? term
            .split(/\s+/)
            .filter((w) => w.length > 0)
            .map((w) => `"${w.replace(/"/g, '""')}"`)
            .join(' ')
        : undefined;

      if (term && !sanitizedQuery) {
        return null;
      }

      return client.searchCount(
        rooms,
        sanitizedQuery ?? '',
        senders,
        mentionedUser,
        mentionedRoom,
        mentionedUserIds,
        domains,
        hasTypes,
        reactions,
        afterTs,
        beforeTs,
        signal
      );
    },
    [
      rooms,
      mx,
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
