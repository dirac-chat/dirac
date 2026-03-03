import {
  IEventWithRoomId,
  IResultContext,
  ISearchRequestBody,
  ISearchResponse,
  ISearchResult,
  SearchOrderBy,
} from 'matrix-js-sdk';
import { useCallback, useMemo } from 'react';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { getMessageIndexClient } from '../message-index/MessageIndexClient';
import type { StoredMessage } from '../message-index/types';

export type ResultItem = {
  rank: number;
  event: IEventWithRoomId;
  context: IResultContext;
};

export type ResultGroup = {
  roomId: string;
  items: ResultItem[];
};

export type SearchResult = {
  nextToken?: string;
  highlights: string[];
  groups: ResultGroup[];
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
  };

  return searchResult;
};

function storedMessageToResultItem(msg: StoredMessage): ResultItem {
  const content: Record<string, any> = {};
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
      // ignore
    }
  }
  if (msg.mentions_room) {
    content['m.mentions'] = { ...(content['m.mentions'] ?? {}), room: true };
  }
  if (msg.thread_root_id || msg.reply_to_event_id || msg.relation_type) {
    const relatesTo: Record<string, any> = {};
    if (msg.relation_type && msg.thread_root_id) {
      relatesTo.rel_type = msg.relation_type;
      relatesTo.event_id = msg.thread_root_id;
    }
    if (msg.reply_to_event_id) {
      relatesTo['m.in_reply_to'] = { event_id: msg.reply_to_event_id };
    }
    content['m.relates_to'] = relatesTo;
  }

  return {
    rank: 0,
    event: {
      event_id: msg.event_id,
      room_id: msg.room_id,
      sender: msg.sender,
      origin_server_ts: msg.origin_server_ts,
      type: msg.type,
      content,
      state_key: undefined,
      unsigned: {},
    },
    context: {
      events_before: [],
      events_after: [],
      profile_info: {},
    },
  };
}

function groupLocalResults(results: StoredMessage[]): ResultGroup[] {
  const groups: ResultGroup[] = [];

  for (const msg of results) {
    const item = storedMessageToResultItem(msg);
    const lastGroup = groups[groups.length - 1];
    if (lastGroup && lastGroup.roomId === msg.room_id) {
      lastGroup.items.push(item);
    } else {
      groups.push({ roomId: msg.room_id, items: [item] });
    }
  }

  return groups;
}

export type MessageSearchParams = {
  term?: string;
  order?: string;
  rooms?: string[];
  senders?: string[];
};
export const useMessageSearch = (params: MessageSearchParams) => {
  const mx = useMatrixClient();
  const { term, order, rooms, senders } = params;
  const [encryptedSearchIndex] = useSetting(settingsAtom, 'encryptedSearchIndex');

  // Split rooms into encrypted and unencrypted
  const { encryptedRooms, unencryptedRooms } = useMemo(() => {
    if (!rooms) return { encryptedRooms: [] as string[], unencryptedRooms: undefined as string[] | undefined };
    const enc: string[] = [];
    const unenc: string[] = [];
    for (const roomId of rooms) {
      const room = mx.getRoom(roomId);
      if (room?.hasEncryptionStateEvent()) {
        enc.push(roomId);
      } else {
        unenc.push(roomId);
      }
    }
    return {
      encryptedRooms: enc,
      unencryptedRooms: unenc.length > 0 ? unenc : undefined,
    };
  }, [mx, rooms]);

  const searchMessages = useCallback(
    async (nextBatch?: string) => {
      if (!term)
        return {
          highlights: [],
          groups: [],
        };
      const limit = 20;

      // Parse nextBatch for both server and local offsets
      let serverNextBatch: string | undefined;
      let localOffset = 0;
      if (nextBatch) {
        try {
          const parsed = JSON.parse(nextBatch);
          serverNextBatch = parsed.server;
          localOffset = parsed.local ?? 0;
        } catch {
          serverNextBatch = nextBatch;
        }
      }

      let serverResult: SearchResult = { highlights: [], groups: [] };
      let localResult: SearchResult = { highlights: [], groups: [] };
      let nextServerBatch: string | undefined;
      let nextLocalOffset: number | undefined;

      // Server search for unencrypted rooms
      const hasUnencryptedRooms = !rooms || (unencryptedRooms && unencryptedRooms.length > 0);
      if (hasUnencryptedRooms) {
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
                rooms: unencryptedRooms,
                senders,
              },
              include_state: false,
              order_by: order as SearchOrderBy.Recent,
              search_term: term,
            },
          },
        };

        const r = await mx.search({
          body: requestBody,
          next_batch: serverNextBatch === '' ? undefined : serverNextBatch,
        });
        serverResult = parseSearchResult(r);
        nextServerBatch = serverResult.nextToken;
      }

      // Local search for encrypted rooms
      if (encryptedSearchIndex && encryptedRooms.length > 0) {
        const client = getMessageIndexClient();
        if (client.isInitialized() && client.isPersistentStorageAvailable()) {
          const sanitizedQuery = term
            .split(/\s+/)
            .filter((w) => w.length > 0)
            .map((w) => `"${w.replace(/"/g, '""')}"`)
            .join(' ');

          if (sanitizedQuery) {
            const allLocalResults: StoredMessage[] = [];
            let localHasMore = false;

            for (const roomId of encryptedRooms) {
              try {
                const { results, total } = await client.search(
                  roomId,
                  sanitizedQuery,
                  limit,
                  localOffset
                );
                allLocalResults.push(...results);
                if (localOffset + results.length < total) {
                  localHasMore = true;
                }
              } catch {
                // skip rooms that fail to search
              }
            }

            const highlights = term.split(/\s+/).filter((w) => w.length > 0);
            localResult = {
              highlights,
              groups: groupLocalResults(allLocalResults),
            };

            if (localHasMore) {
              nextLocalOffset = localOffset + limit;
            }
          }
        }
      }

      // Merge results
      const mergedGroups = [...serverResult.groups, ...localResult.groups];
      const mergedHighlights = Array.from(
        new Set([...serverResult.highlights, ...localResult.highlights])
      );

      // Build combined nextToken
      let combinedNextToken: string | undefined;
      if (nextServerBatch || nextLocalOffset !== undefined) {
        combinedNextToken = JSON.stringify({
          server: nextServerBatch,
          local: nextLocalOffset ?? localOffset,
        });
      }

      return {
        nextToken: combinedNextToken,
        highlights: mergedHighlights,
        groups: mergedGroups,
      };
    },
    [mx, term, order, rooms, senders, encryptedRooms, unencryptedRooms, encryptedSearchIndex]
  );

  return searchMessages;
};
