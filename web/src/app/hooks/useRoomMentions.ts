import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Direction, MatrixEvent, Room } from 'matrix-js-sdk';
import { useMatrixClient } from './useMatrixClient';
import { extractIndexableEvent } from '../features/message-index/eventExtractor';
import { getMessageIndexClient } from '../features/message-index/MessageIndexClient';
import type { RoomIndexStatus, StoredMessage } from '../features/message-index/types';
import { useSetting } from '../state/hooks/settings';
import { settingsAtom } from '../state/settings';

const PAGE_SIZE = 20;
const HISTORY_BATCH_SIZE = 100;

export type RoomMentionItem = {
  eventId: string;
  originServerTs: number;
};

type RoomMentionsState = {
  mentions: RoomMentionItem[];
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  error?: string;
  unavailableReason?: string;
  incomplete: boolean;
  roomIndexStatus: RoomIndexStatus | null;
};

const getMentionFromEvent = (event: MatrixEvent, myUserId: string): RoomMentionItem | null => {
  const indexable = extractIndexableEvent(event, myUserId);
  if (!indexable || !indexable.mentionsUser || indexable.sender === myUserId) return null;

  return {
    eventId: indexable.eventId,
    originServerTs: indexable.originServerTs,
  };
};

const mapStoredMentions = (results: StoredMessage[], myUserId: string): RoomMentionItem[] =>
  results
    .filter((msg) => msg.sender !== myUserId && msg.mentions_user)
    .map((msg) => ({
      eventId: msg.event_id,
      originServerTs: msg.origin_server_ts,
    }));

export function useRoomMentions(room: Room): RoomMentionsState & { loadMore: () => Promise<void> } {
  const mx = useMatrixClient();
  const [encryptedSearchIndex] = useSetting(settingsAtom, 'encryptedSearchIndex');
  const userId = mx.getUserId();
  const isEncrypted = room.hasEncryptionStateEvent();

  const [state, setState] = useState<RoomMentionsState>({
    mentions: [],
    loading: true,
    loadingMore: false,
    hasMore: true,
    incomplete: false,
    roomIndexStatus: null,
  });

  const seenEventIdsRef = useRef<Set<string>>(new Set());
  const liveMentionsRef = useRef<RoomMentionItem[]>([]);
  const queuedHistoryMentionsRef = useRef<RoomMentionItem[]>([]);
  const liveOffsetRef = useRef(0);
  const nextTokenRef = useRef<string | undefined>();
  const localOffsetRef = useRef(0);
  const loadingRef = useRef(false);
  const resetState = useCallback(() => {
    seenEventIdsRef.current = new Set();
    queuedHistoryMentionsRef.current = [];
    liveOffsetRef.current = 0;
    localOffsetRef.current = 0;
    nextTokenRef.current = room.getLiveTimeline().getPaginationToken(Direction.Backward) ?? undefined;
    if (userId && !isEncrypted) {
      const liveEvents = room.getLiveTimeline().getEvents();
      liveMentionsRef.current = liveEvents
        .slice()
        .reverse()
        .flatMap((event) => {
          const mention = getMentionFromEvent(event, userId);
          return mention ? [mention] : [];
        });
    } else {
      liveMentionsRef.current = [];
    }
    setState({
      mentions: [],
      loading: true,
      loadingMore: false,
      hasMore: true,
      incomplete: false,
      roomIndexStatus: null,
    });
  }, [room, userId, isEncrypted]);

  const appendMentions = useCallback((items: RoomMentionItem[]) => {
    if (items.length === 0) return 0;
    const unique = items.filter((item) => {
      if (seenEventIdsRef.current.has(item.eventId)) return false;
      seenEventIdsRef.current.add(item.eventId);
      return true;
    });
    if (unique.length === 0) return 0;
    setState((current) => ({
      ...current,
      mentions: [...current.mentions, ...unique],
    }));
    return unique.length;
  }, []);

  const loadMore = useCallback(async () => {
    if (!userId || loadingRef.current) return;
    loadingRef.current = true;
    setState((current) => ({
      ...current,
      error: undefined,
      loadingMore: !current.loading,
    }));

    try {
      if (isEncrypted) {
        if (!encryptedSearchIndex) {
          setState((current) => ({
            ...current,
            loading: false,
            loadingMore: false,
            hasMore: false,
            unavailableReason: 'Enable encrypted search indexing to browse mentions in this room.',
          }));
          return;
        }

        const client = getMessageIndexClient();
        await client.init(userId);

        if (!client.isPersistentStorageAvailable()) {
          setState((current) => ({
            ...current,
            loading: false,
            loadingMore: false,
            hasMore: false,
            unavailableReason: 'Persistent local storage is unavailable, so encrypted mentions cannot be listed.',
          }));
          return;
        }

        const [status, result] = await Promise.all([
          client.getRoomStatus(room.roomId),
          client.listMentions(room.roomId, PAGE_SIZE, localOffsetRef.current),
        ]);

        const mentions = mapStoredMentions(result.results, userId);
        appendMentions(mentions);
        localOffsetRef.current += result.results.length;

        setState((current) => ({
          ...current,
          loading: false,
          loadingMore: false,
          hasMore: localOffsetRef.current < result.total,
          incomplete: !(status?.isBackwardComplete ?? false),
          roomIndexStatus: status,
        }));
        return;
      }

      let added = 0;
      const liveMentions = liveMentionsRef.current;
      if (liveOffsetRef.current < liveMentions.length) {
        const slice = liveMentions.slice(liveOffsetRef.current, liveOffsetRef.current + PAGE_SIZE);
        liveOffsetRef.current += slice.length;
        added += appendMentions(slice);
      }

      if (added < PAGE_SIZE && queuedHistoryMentionsRef.current.length > 0) {
        const slice = queuedHistoryMentionsRef.current.slice(0, PAGE_SIZE - added);
        queuedHistoryMentionsRef.current = queuedHistoryMentionsRef.current.slice(slice.length);
        added += appendMentions(slice);
      }

      let token = nextTokenRef.current;
      while (added < PAGE_SIZE && token) {
        // History pagination is token-based and must run sequentially.
        // eslint-disable-next-line no-await-in-loop
        const response = (await mx.createMessagesRequest(
          room.roomId,
          token,
          HISTORY_BATCH_SIZE,
          Direction.Backward,
          undefined
        )) as { chunk?: unknown[]; end?: string };

        const chunk = response.chunk ?? [];
        token = response.end;
        nextTokenRef.current = token;

        const mentions = chunk.flatMap((rawEvent) => {
          const event = new MatrixEvent(rawEvent);
          const mention = getMentionFromEvent(event, userId);
          return mention ? [mention] : [];
        });

        const nextSlice = mentions.slice(0, PAGE_SIZE - added);
        queuedHistoryMentionsRef.current.push(...mentions.slice(nextSlice.length));
        added += appendMentions(nextSlice);

        if (chunk.length === 0) {
          token = undefined;
          nextTokenRef.current = undefined;
          break;
        }
      }

      setState((current) => ({
        ...current,
        loading: false,
        loadingMore: false,
        hasMore:
          liveOffsetRef.current < liveMentionsRef.current.length || nextTokenRef.current !== undefined,
        roomIndexStatus: null,
      }));
    } catch (err) {
      setState((current) => ({
        ...current,
        loading: false,
        loadingMore: false,
        error: err instanceof Error ? err.message : 'Failed to load mentions.',
      }));
    } finally {
      loadingRef.current = false;
    }
  }, [appendMentions, encryptedSearchIndex, isEncrypted, mx, room.roomId, userId]);

  useEffect(() => {
    resetState();
  }, [resetState]);

  useEffect(() => {
    if (!userId) {
      setState({
        mentions: [],
        loading: false,
        loadingMore: false,
        hasMore: false,
        incomplete: false,
        unavailableReason: 'You must be signed in to load mentions.',
        roomIndexStatus: null,
      });
      return;
    }

    loadMore().catch(() => undefined);
  }, [loadMore, userId]);

  return useMemo(
    () => ({
      ...state,
      loadMore,
    }),
    [state, loadMore]
  );
}
