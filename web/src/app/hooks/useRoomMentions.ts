/* eslint-disable no-await-in-loop, no-restricted-syntax */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Direction, EventType, MatrixEvent, Room } from 'matrix-js-sdk';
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

type RoomMentionsControls = {
  loadMore: (count?: number, fetchHistory?: boolean) => Promise<void>;
  /** True while "scan until a new mention is found" is running. */
  autoScanning: boolean;
  startAutoScan: () => Promise<void>;
  stopAutoScan: () => void;
};

export function useRoomMentions(room: Room): RoomMentionsState & RoomMentionsControls {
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
  // Mirrors `state.hasMore` so the auto-scan loop can read it synchronously
  // between iterations without depending on a re-render.
  const hasMoreRef = useRef(true);
  // Set while "scan until a new mention is found" is running.
  const autoScanRef = useRef(false);
  const [autoScanning, setAutoScanning] = useState(false);

  const resetState = useCallback(() => {
    scannedIdsRef.current = new Set();
    mentionsRef.current = [];
    nextTokenRef.current = room.getLiveTimeline().getPaginationToken(Direction.Backward) ?? undefined;
    decryptionFailuresRef.current = 0;
    localOffsetRef.current = 0;
    modeRef.current = 'unknown';
    hydratedRef.current = false;
    hasMoreRef.current = true;
    autoScanRef.current = false;
    setAutoScanning(false);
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

  const loadMore = useCallback(async (count: number = HISTORY_BATCH_SIZE, fetchHistory = true) => {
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

        hasMoreRef.current = localOffsetRef.current < result.total;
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

      // Persist a consistent snapshot. `scannedIds` must be copied: it is mutated
      // in place while scanning, so storing the live reference would let the
      // cache's scanned set race ahead of its mentions whenever a scan is
      // interrupted (e.g. a rate-limited fetch) before this point — leaving event
      // ids marked "seen" with their mentions never saved, so they are skipped
      // and lost on the next open. Called after every commit so partial progress
      // survives a closed menu instead of being dropped.
      const persist = () => {
        liveScanCache.set(key, {
          mentions: mentionsRef.current,
          scannedIds: new Set(scannedIdsRef.current),
          nextToken: nextTokenRef.current,
          decryptionFailures: decryptionFailuresRef.current,
        });
      };

      const crypto = isEncrypted ? mx.getCrypto() : null;
      const processEvents = async (events: MatrixEvent[]): Promise<RoomMentionItem[]> => {
        const found: RoomMentionItem[] = [];
        for (const event of events) {
          const id = event.getId();
          if (!id || scannedIdsRef.current.has(id)) continue;
          scannedIdsRef.current.add(id);

          // Mentions live inside the ciphertext, so encrypted events must be
          // decrypted before they can be inspected. Only attempt this for events
          // that are STILL encrypted: live-timeline events are already decrypted
          // by the SDK, and re-running attemptDecryption on them can throw —
          // which silently dropped the most recent mentions. Freshly fetched
          // history events arrive as `m.room.encrypted` and do need this step.
          if (crypto && event.getType() === EventType.RoomMessageEncrypted) {
            try {
              await event.attemptDecryption(crypto as CryptoBackend, { isRetry: true });
            } catch {
              // Outcome is handled by the type check below.
            }
          }

          // Still encrypted after the attempt means the keys are unavailable;
          // skip it (it is already marked scanned, so it is not retried).
          if (event.getType() === EventType.RoomMessageEncrypted) {
            decryptionFailuresRef.current += 1;
            continue;
          }

          const mention = getMentionFromEvent(event, userId);
          if (mention) found.push(mention);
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

      const localBatch = localUnscanned.slice(0, count);
      commitMentions(await processEvents(localBatch));
      persist();

      // Page older history until the budget is spent or there is nothing left.
      // The server caps how many events a single request returns, so a large
      // budget (e.g. the 1000-message scan) is filled across several requests
      // rather than assuming one request yields the full amount. Skipped when
      // fetchHistory is false (menu reopen) so opens stay instant — only the
      // explicit scan controls and the first open page the network.
      let budget = fetchHistory ? count - localBatch.length : 0;
      while (budget > 0 && nextTokenRef.current) {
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
        persist();
        budget -= chunk.length;
      }

      const remainingLocal = localUnscanned.length - localBatch.length;
      const hasMore = remainingLocal > 0 || nextTokenRef.current !== undefined;
      hasMoreRef.current = hasMore;

      persist();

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

  const stopAutoScan = useCallback(() => {
    autoScanRef.current = false;
    setAutoScanning(false);
  }, []);

  // Scan batch after batch until a new mention turns up, history is exhausted,
  // or the user stops it. Progress is tracked via the scanned-id count so the
  // loop bails out (instead of spinning) if a `loadMore` makes no headway —
  // e.g. it short-circuited because another scan was already running.
  const startAutoScan = useCallback(async () => {
    if (autoScanRef.current) return;
    autoScanRef.current = true;
    setAutoScanning(true);
    try {
      while (autoScanRef.current && hasMoreRef.current) {
        const beforeMentions = mentionsRef.current.length;
        const beforeScanned = scannedIdsRef.current.size;
        await loadMore(HISTORY_BATCH_SIZE);
        if (mentionsRef.current.length > beforeMentions) break;
        if (scannedIdsRef.current.size === beforeScanned) break;
      }
    } finally {
      autoScanRef.current = false;
      setAutoScanning(false);
    }
  }, [loadMore]);

  // Halt any in-flight auto-scan when the menu unmounts.
  useEffect(() => () => {
    autoScanRef.current = false;
  }, []);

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

    // Page history only the first time this room's menu is opened (no cache
    // yet). On reopens the cached results plus a quick rescan of the loaded
    // live timeline are enough, so the open stays instant and the scanned
    // count does not creep up by a batch every time.
    const seeded = liveScanCache.has(liveCacheKey(userId, room.roomId));
    loadMore(HISTORY_BATCH_SIZE, !seeded).catch(() => undefined);
  }, [loadMore, room.roomId, userId]);

  return useMemo(
    () => ({
      ...state,
      loadMore,
      autoScanning,
      startAutoScan,
      stopAutoScan,
    }),
    [state, loadMore, autoScanning, startAutoScan, stopAutoScan]
  );
}
