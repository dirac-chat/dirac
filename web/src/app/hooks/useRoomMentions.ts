/* eslint-disable no-await-in-loop, no-restricted-syntax */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Direction, MatrixEvent, Room } from 'matrix-js-sdk';
import type { CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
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
  scannedMessageCount: number;
  /** True when an encrypted room is being scanned live because its index is unavailable. */
  fallbackActive: boolean;
  decryptionFailures: number;
};

/**
 * In-memory cache for the live-scan path (unencrypted rooms and the encrypted
 * fallback). It holds only bookkeeping and result pointers — never decrypted
 * content, which stays owned by the SDK and the render path. Keyed by
 * `userId|roomId` to avoid cross-account leakage; cleared on logout by the page
 * reload in `logoutClient`.
 */
type LiveScanCacheEntry = {
  mentions: RoomMentionItem[];
  scannedIds: Set<string>;
  nextToken: string | undefined;
  decryptionFailures: number;
};
const liveScanCache = new Map<string, LiveScanCacheEntry>();
const liveCacheKey = (userId: string, roomId: string) => `${userId}|${roomId}`;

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

type ScanMode = 'unknown' | 'index' | 'live';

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
    fallbackActive: false,
    decryptionFailures: 0,
  });

  // Live-scan bookkeeping. `scannedIds` tracks every event we've already looked
  // at (mention or not) so re-scans and the live-timeline delta merge dedupe
  // correctly; `mentions` is kept sorted newest-first by origin ts.
  const scannedIdsRef = useRef<Set<string>>(new Set());
  const mentionsRef = useRef<RoomMentionItem[]>([]);
  const nextTokenRef = useRef<string | undefined>();
  const decryptionFailuresRef = useRef(0);
  // Index-path paging offset into the local SQLite results.
  const localOffsetRef = useRef(0);
  const modeRef = useRef<ScanMode>('unknown');
  const hydratedRef = useRef(false);
  const loadingRef = useRef(false);

  const resetState = useCallback(() => {
    scannedIdsRef.current = new Set();
    mentionsRef.current = [];
    nextTokenRef.current = room.getLiveTimeline().getPaginationToken(Direction.Backward) ?? undefined;
    decryptionFailuresRef.current = 0;
    localOffsetRef.current = 0;
    modeRef.current = 'unknown';
    hydratedRef.current = false;
    setState({
      mentions: [],
      loading: true,
      loadingMore: false,
      hasMore: true,
      incomplete: false,
      roomIndexStatus: null,
      scannedMessageCount: 0,
      fallbackActive: false,
      decryptionFailures: 0,
    });
  }, [room]);

  // Merge freshly found mentions into the running list, dedupe by event id, and
  // keep it sorted newest-first regardless of the order they were scanned in.
  const commitMentions = useCallback((found: RoomMentionItem[]) => {
    if (found.length === 0) return;
    const byId = new Map(mentionsRef.current.map((m) => [m.eventId, m]));
    found.forEach((m) => byId.set(m.eventId, m));
    mentionsRef.current = Array.from(byId.values()).sort(
      (a, b) => b.originServerTs - a.originServerTs
    );
  }, []);

  // Decide once per menu session whether to read the local index or scan live.
  // Encrypted rooms only use the index when indexing is enabled, persistent
  // storage works, and continuous backfetching is on for this room; otherwise
  // we fall back to a live scan (also the path for users whose SQLite/OPFS
  // backend cannot initialize at all).
  const resolveMode = useCallback(async (): Promise<'index' | 'live'> => {
    if (modeRef.current !== 'unknown') return modeRef.current;

    let mode: 'index' | 'live' = 'live';
    if (isEncrypted && encryptedSearchIndex && userId) {
      try {
        const client = getMessageIndexClient();
        await client.init(userId);
        if (client.isPersistentStorageAvailable()) {
          const status = await client.getRoomStatus(room.roomId);
          if (status?.backfetchEnabled) mode = 'index';
        }
      } catch {
        mode = 'live';
      }
    }

    modeRef.current = mode;
    return mode;
  }, [isEncrypted, encryptedSearchIndex, userId, room.roomId]);

  const loadMore = useCallback(async () => {
    if (!userId || loadingRef.current) return;
    loadingRef.current = true;
    setState((current) => ({
      ...current,
      error: undefined,
      loadingMore: !current.loading,
    }));

    try {
      const mode = await resolveMode();

      if (mode === 'index') {
        // A stale fallback cache from a previous session is never read here, but
        // drop it so it cannot grow unbounded once the room is indexed.
        liveScanCache.delete(liveCacheKey(userId, room.roomId));

        const client = getMessageIndexClient();
        await client.init(userId);

        const [status, result] = await Promise.all([
          client.getRoomStatus(room.roomId),
          client.listMentions(room.roomId, PAGE_SIZE, localOffsetRef.current),
        ]);

        commitMentions(mapStoredMentions(result.results, userId));
        localOffsetRef.current += result.results.length;

        setState((current) => ({
          ...current,
          loading: false,
          loadingMore: false,
          hasMore: localOffsetRef.current < result.total,
          incomplete: !(status?.isBackwardComplete ?? false),
          roomIndexStatus: status,
          mentions: mentionsRef.current,
          fallbackActive: false,
        }));
        return;
      }

      // Live scan: unencrypted rooms, and encrypted rooms with no usable index.
      const key = liveCacheKey(userId, room.roomId);
      if (!hydratedRef.current) {
        hydratedRef.current = true;
        const cached = liveScanCache.get(key);
        if (cached) {
          scannedIdsRef.current = new Set(cached.scannedIds);
          mentionsRef.current = [...cached.mentions];
          nextTokenRef.current = cached.nextToken;
          decryptionFailuresRef.current = cached.decryptionFailures;
        }
      }

      const crypto = isEncrypted ? mx.getCrypto() : null;
      const processEvents = async (events: MatrixEvent[]): Promise<RoomMentionItem[]> => {
        const found: RoomMentionItem[] = [];
        for (const event of events) {
          const id = event.getId();
          if (id && !scannedIdsRef.current.has(id)) {
            scannedIdsRef.current.add(id);

            // Mentions live inside the ciphertext, so encrypted events must be
            // decrypted before they can be inspected. Events from the in-memory
            // live timeline are already decrypted by the SDK; only fetched ones
            // need this step. Undecryptable events are skipped and not retried.
            let decryptFailed = false;
            if (crypto && event.isEncrypted()) {
              try {
                await event.attemptDecryption(crypto as CryptoBackend, { isRetry: true });
              } catch {
                decryptionFailuresRef.current += 1;
                decryptFailed = true;
              }
            }

            if (!decryptFailed) {
              const mention = getMentionFromEvent(event, userId);
              if (mention) found.push(mention);
            }
          }
        }
        return found;
      };

      // Scan unseen events from the in-memory live timeline first (cheap, and
      // already decrypted), then page older history from the server within the
      // per-load budget. Crossing the whole live timeline before paging means
      // the backward token never opens a gap.
      const localUnscanned = room
        .getLiveTimeline()
        .getEvents()
        .slice()
        .reverse()
        .filter((event) => {
          const id = event.getId();
          return Boolean(id) && !scannedIdsRef.current.has(id as string);
        });

      const localBatch = localUnscanned.slice(0, HISTORY_BATCH_SIZE);
      commitMentions(await processEvents(localBatch));

      const budget = HISTORY_BATCH_SIZE - localBatch.length;
      if (budget > 0 && nextTokenRef.current) {
        const response = (await mx.createMessagesRequest(
          room.roomId,
          nextTokenRef.current,
          budget,
          Direction.Backward,
          undefined
        )) as { chunk?: unknown[]; end?: string };

        const chunk = response.chunk ?? [];
        nextTokenRef.current = chunk.length === 0 ? undefined : response.end ?? undefined;
        const fetchedEvents = chunk.map((rawEvent) => new MatrixEvent(rawEvent as any));
        commitMentions(await processEvents(fetchedEvents));
      }

      const remainingLocal = localUnscanned.length - localBatch.length;
      const hasMore = remainingLocal > 0 || nextTokenRef.current !== undefined;

      liveScanCache.set(key, {
        mentions: mentionsRef.current,
        scannedIds: scannedIdsRef.current,
        nextToken: nextTokenRef.current,
        decryptionFailures: decryptionFailuresRef.current,
      });

      setState((current) => ({
        ...current,
        loading: false,
        loadingMore: false,
        hasMore,
        incomplete: false,
        roomIndexStatus: null,
        mentions: mentionsRef.current,
        scannedMessageCount: scannedIdsRef.current.size,
        fallbackActive: isEncrypted,
        decryptionFailures: decryptionFailuresRef.current,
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
  }, [commitMentions, isEncrypted, mx, resolveMode, room, userId]);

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
        fallbackActive: false,
        decryptionFailures: 0,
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
