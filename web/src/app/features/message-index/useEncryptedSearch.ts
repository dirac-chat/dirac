import { useCallback } from 'react';
import { SearchOrderBy } from 'matrix-js-sdk';
import { getMessageIndexClient } from './MessageIndexClient';
import type { SearchResult, ResultItem, ResultGroup } from '../message-search/useMessageSearch';
import type { StoredMessage } from './types';
import { storedMessageToEventWithRoomId } from './storedEventMapper';

function groupByRoom(results: StoredMessage[]): ResultGroup[] {
  const groups: ResultGroup[] = [];

  results.forEach((msg) => {
    const item: ResultItem = {
      rank: 0,
      event: storedMessageToEventWithRoomId(msg),
      context: {
        events_before: [],
        events_after: [],
        profile_info: {},
      },
    };

    const lastGroup = groups[groups.length - 1];
    if (lastGroup && lastGroup.roomId === msg.room_id) {
      lastGroup.items.push(item);
    } else {
      groups.push({ roomId: msg.room_id, items: [item] });
    }
  });

  return groups;
}

export type EncryptedSearchParams = {
  term?: string;
  roomId: string;
  order?: string;
  afterTs?: number;
  beforeTs?: number;
};

export const useEncryptedSearch = (params: EncryptedSearchParams) => {
  const { term, roomId, order, afterTs, beforeTs } = params;

  const searchMessages = useCallback(
    async (nextBatch?: string): Promise<SearchResult> => {
      if (!term) {
        return { highlights: [], groups: [] };
      }

      const client = getMessageIndexClient();
      const limit = 20;

      // Sanitize query for FTS5: wrap each word in quotes for literal matching
      const sanitizedQuery = term
        .split(/\s+/)
        .filter((w) => w.length > 0)
        .map((w) => `"${w.replace(/"/g, '""')}"`)
        .join(' ');

      if (!sanitizedQuery) {
        return { highlights: [], groups: [] };
      }

      const { results, total } = await client.search(
        [roomId],
        sanitizedQuery,
        order ?? SearchOrderBy.Recent,
        limit,
        nextBatch,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        afterTs,
        beforeTs
      );

      const highlights = term.split(/\s+/).filter((w) => w.length > 0);
      const lastResult = results[results.length - 1];
      const hasMore = results.length > 0 && results.length < total;
      let nextToken: string | undefined;

      if (hasMore && lastResult) {
        if (order === SearchOrderBy.Rank) {
          nextToken = String((nextBatch ? parseInt(nextBatch, 10) : 0) + results.length);
        } else {
          nextToken = JSON.stringify({
            ts: lastResult.origin_server_ts,
            eventId: lastResult.event_id,
          });
        }
      }

      return {
        nextToken,
        highlights,
        groups: groupByRoom(results),
      };
    },
    [term, roomId, order, afterTs, beforeTs]
  );

  return searchMessages;
};
