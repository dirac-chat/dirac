import { useCallback } from 'react';
import { SearchOrderBy, type IEventWithRoomId } from 'matrix-js-sdk';
import { getMessageIndexClient } from './MessageIndexClient';
import type { SearchResult, ResultItem, ResultGroup } from '../message-search/useMessageSearch';
import type { StoredMessage } from './types';

function storedMessageToEventWithRoomId(msg: StoredMessage): IEventWithRoomId {
  const content: Record<string, unknown> = {};
  if (msg.msgtype) content.msgtype = msg.msgtype;
  if (msg.body) content.body = msg.body;
  if (msg.formatted_body) {
    content.formatted_body = msg.formatted_body;
    content.format = 'org.matrix.custom.html';
  }
  if (msg.mention_user_ids) {
    try {
      content['m.mentions'] = { user_ids: JSON.parse(msg.mention_user_ids) };
    } catch {
      // ignore parse errors
    }
  }
  if (msg.mentions_room) {
    content['m.mentions'] = { ...(content['m.mentions'] ?? {}), room: true };
  }

  const event: IEventWithRoomId = {
    event_id: msg.event_id,
    room_id: msg.room_id,
    sender: msg.sender,
    origin_server_ts: msg.origin_server_ts,
    type: msg.type,
    content,
    state_key: undefined,
    unsigned: {},
  };

  if (msg.thread_root_id || msg.reply_to_event_id || msg.relation_type) {
    const relatesTo: Record<string, unknown> = {};
    if (msg.relation_type && msg.thread_root_id) {
      relatesTo.rel_type = msg.relation_type;
      relatesTo.event_id = msg.thread_root_id;
    }
    if (msg.reply_to_event_id) {
      relatesTo['m.in_reply_to'] = { event_id: msg.reply_to_event_id };
    }
    event.content['m.relates_to'] = relatesTo;
  }

  return event;
}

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
