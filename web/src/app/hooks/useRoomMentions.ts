import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Direction, MatrixEvent, Room } from 'matrix-js-sdk';
import { useMatrixClient } from './useMatrixClient';
import { extractIndexableEvent } from '../features/message-index/eventExtractor';
import { getMessageIndexClient } from '../features/message-index/MessageIndexClient';
import type { RoomIndexStatus, StoredMessage } from '../features/message-index/types';
import { ENCRYPTED_SEARCH_STORAGE_UNAVAILABLE_REASON } from '../features/message-index/useEncryptedSearchAvailability';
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
  scannedMessageCount: number;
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
    scannedMessageCount: 0,
  });

  const seenEventIdsRef = useRef<Set<string>>(new Set());
  const pendingEventsRef = useRef<MatrixEvent[]>([]);
  const nextTokenRef = useRef<string | undefined>();
  const localOffsetRef = useRef(0);
  const loadingRef = useRef(false);
  const resetState = useCallback(() => {
    seenEventIdsRef.current = new Set();
    localOffsetRef.current = 0;
    nextTokenRef.current = room.getLiveTimeline().getPaginationToken(Direction.Backward) ?? undefined;
    if (userId && !isEncrypted) {
      pendingEventsRef.current = room.getLiveTimeline().getEvents().slice().reverse();
    } else {
      pendingEventsRef.current = [];
    }
    setState({
      mentions: [],
      loading: true,
      loadingMore: false,
      hasMore: true,
      incomplete: false,
      roomIndexStatus: null,
      scannedMessageCount: 0,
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
            unavailableReason: ENCRYPTED_SEARCH_STORAGE_UNAVAILABLE_REASON,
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

      let scannedThisLoad = 0;
      const localEvents = pendingEventsRef.current.splice(0, HISTORY_BATCH_SIZE);
      scannedThisLoad += localEvents.length;

      const localMentions = localEvents.flatMap((event) => {
        const mention = getMentionFromEvent(event, userId);
        return mention ? [mention] : [];
      });
      appendMentions(localMentions);

      if (scannedThisLoad < HISTORY_BATCH_SIZE && nextTokenRef.current) {
        const response = (await mx.createMessagesRequest(
          room.roomId,
          nextTokenRef.current,
          HISTORY_BATCH_SIZE - scannedThisLoad,
          Direction.Backward,
          undefined
        )) as { chunk?: unknown[]; end?: string };

        const chunk = response.chunk ?? [];
        nextTokenRef.current = response.end;
        const fetchedEvents = chunk.map((rawEvent) => new MatrixEvent(rawEvent as any));
        scannedThisLoad += fetchedEvents.length;

        const fetchedMentions = fetchedEvents.flatMap((event) => {
          const mention = getMentionFromEvent(event, userId);
          return mention ? [mention] : [];
        });
        appendMentions(fetchedMentions);

        if (chunk.length === 0) {
          nextTokenRef.current = undefined;
        }
      }

      setState((current) => ({
        ...current,
        loading: false,
        loadingMore: false,
        hasMore: pendingEventsRef.current.length > 0 || nextTokenRef.current !== undefined,
        roomIndexStatus: null,
        scannedMessageCount: current.scannedMessageCount + scannedThisLoad,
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
        scannedMessageCount: 0,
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
