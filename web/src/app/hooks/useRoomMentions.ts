/* eslint-disable no-await-in-loop, no-restricted-syntax, no-continue */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Direction, EventType, MatrixEvent, Room } from 'matrix-js-sdk';
import type { CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { useMatrixClient } from './useMatrixClient';
import { extractIndexableEvent } from '../features/message-index/eventExtractor';
import { getMessageIndexClient } from '../features/message-index/MessageIndexClient';
import type { RoomIndexStatus, MentionCursor } from '../features/message-index/types';
import { useSetting } from '../state/hooks/settings';
import { settingsAtom } from '../state/settings';
import { getMxIdLocalPart } from '../utils/matrix';
import { matchesRecentMention } from '../notifications/mentions';
import {
  advanceIndexedMentions,
  reopenIndexedMentions,
  emptyIndexedMentionProgress,
  IndexedMentionProgress,
} from '../features/message-index/indexedMentionScanner';

import { canSearchMentionNames } from '../features/message-index/nameMentionsQuery';
import { getNotificationDisplayName } from '../notifications/displayName';

const indexedScanCache = new Map<string, IndexedMentionProgress>();

const PAGE_SIZE = 20;
const HISTORY_BATCH_SIZE = 100;
// Adaptive auto-scan bounds: the batch grows through empty stretches but never
// exceeds SCAN_MAX_BATCH (large pages get slow/flaky server-side), and backs off
// — halving, floored at HISTORY_BATCH_SIZE — after any page slower than SCAN_SLOW_MS.
const SCAN_MAX_BATCH = 1500;
const SCAN_SLOW_MS = 4000;

export type RoomMentionItem = {
  eventId: string;
  originServerTs: number;
};

type RoomMentionsState = {
  mentions: RoomMentionItem[];
  indexedResults: boolean;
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
  /** origin_server_ts of the oldest event scanned so far (live path); how far back we've reached. */
  oldestScannedTs?: number;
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
  /** Backward pagination token at the bottom of the contiguous scanned region. */
  tailToken: string | undefined;
  /** Newest event id of the contiguous scanned region (its top edge). */
  topEventId: string | undefined;
  /** Backward token of an in-progress gap heal; undefined when fully bridged. */
  healToken: string | undefined;
  /** Top edge to claim once the in-progress heal reconnects (live edge at heal start). */
  pendingTopEventId: string | undefined;
  decryptionFailures: number;
  /** Oldest origin_server_ts scanned, for the time-depth readout. */
  oldestScannedTs: number | undefined;
};
const liveScanCache = new Map<string, LiveScanCacheEntry>();
const liveCacheKey = (userId: string, roomId: string, names: string[]) =>
  JSON.stringify([userId, roomId, names]);

const getMentionFromEvent = (
  event: MatrixEvent,
  myUserId: string,
  names: string[]
): RoomMentionItem | null => {
  const indexable = extractIndexableEvent(
    {
      event_id: event.getId(),
      sender: event.getSender(),
      origin_server_ts: event.getTs(),
      type: event.getType(),
      content: event.getContent() as Record<string, unknown>,
      unsigned: event.isRedacted() ? { redacted_because: true } : undefined,
    },
    event.getRoomId() ?? '',
    myUserId
  );
  if (
    !indexable ||
    !matchesRecentMention(indexable.effectiveContent, myUserId, names) ||
    indexable.sender === myUserId
  )
    return null;

  return {
    eventId: indexable.eventId,
    originServerTs: indexable.originServerTs,
  };
};

type ScanMode = 'unknown' | 'index' | 'live';

type RoomMentionsControls = {
  loadMore: (count?: number, extend?: boolean) => Promise<void>;
  /** True while "scan until a new mention is found" is running. */
  autoScanning: boolean;
  startAutoScan: () => Promise<void>;
  stopAutoScan: () => void;
};

export function useRoomMentions(
  room: Room,
  includeNames = false
): RoomMentionsState & RoomMentionsControls {
  const mx = useMatrixClient();
  const [encryptedSearchIndex] = useSetting(settingsAtom, 'encryptedSearchIndex');
  const userId = mx.getUserId();
  const isEncrypted = room.hasEncryptionStateEvent();
  const displayName = getNotificationDisplayName(mx, room);
  // Keep the search criteria stable until this menu session closes. Room/tab
  // changes remount it, and a reopen picks up any updated profile name.
  const [names] = useState(() =>
    includeNames
      ? [displayName, getMxIdLocalPart(userId ?? '')].filter(
          (name): name is string => !!name?.trim()
        )
      : []
  );
  const activeRef = useRef(true);
  const requestAbortRef = useRef<AbortController>(undefined);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
      requestAbortRef.current?.abort();
    };
  }, []);

  const [state, setState] = useState<RoomMentionsState>({
    mentions: [],
    indexedResults: false,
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
  // Bottom of the single contiguous scanned interval; the deep-extend frontier.
  const tailTokenRef = useRef<string | undefined>(undefined);
  // Top of the contiguous interval (newest scanned event id), and the heal state
  // used to bridge a gap that opens above it when the live timeline is reset.
  const topEventIdRef = useRef<string | undefined>(undefined);
  const healTokenRef = useRef<string | undefined>(undefined);
  const pendingTopRef = useRef<string | undefined>(undefined);
  const decryptionFailuresRef = useRef(0);
  // Oldest origin_server_ts seen across all scanned events; how far back we reached.
  const oldestScannedTsRef = useRef<number | undefined>(undefined);
  // Chronological result cursor, independent of fallback scan progress.
  const resultCursorRef = useRef<MentionCursor>(undefined);
  const indexedProgressRef = useRef<IndexedMentionProgress>(undefined);
  const scanProgressRef = useRef(0);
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
    tailTokenRef.current = undefined;
    topEventIdRef.current = undefined;
    healTokenRef.current = undefined;
    pendingTopRef.current = undefined;
    decryptionFailuresRef.current = 0;
    oldestScannedTsRef.current = undefined;
    resultCursorRef.current = undefined;
    indexedProgressRef.current = undefined;
    scanProgressRef.current = 0;
    modeRef.current = 'unknown';
    hydratedRef.current = false;
    hasMoreRef.current = true;
    autoScanRef.current = false;
    setAutoScanning(false);
    setState({
      mentions: [],
      indexedResults: false,
      loading: true,
      loadingMore: false,
      hasMore: true,
      incomplete: false,
      roomIndexStatus: null,
      scannedMessageCount: 0,
      fallbackActive: false,
      decryptionFailures: 0,
    });
  }, []);

  // Merge freshly found mentions into the running list, dedupe by event id, and
  // keep it sorted newest-first regardless of the order they were scanned in.
  const commitMentions = useCallback((found: RoomMentionItem[]) => {
    if (found.length === 0) return;
    const byId = new Map(mentionsRef.current.map((m) => [m.eventId, m]));
    found.forEach((m) => byId.set(m.eventId, m));
    mentionsRef.current = Array.from(byId.values()).sort((a, b) => {
      if (a.originServerTs !== b.originServerTs) return b.originServerTs - a.originServerTs;
      if (a.eventId === b.eventId) return 0;
      return a.eventId < b.eventId ? 1 : -1;
    });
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

  const loadMore = useCallback(
    async (count: number = HISTORY_BATCH_SIZE, extend = true) => {
      if (!userId || loadingRef.current) return;
      if (!activeRef.current) return;
      loadingRef.current = true;
      const controller = new AbortController();
      requestAbortRef.current = controller;
      setState((current) => ({
        ...current,
        error: undefined,
        loadingMore: !current.loading,
      }));

      try {
        const mode = await resolveMode();
        if (!activeRef.current) return;

        if (mode === 'index') {
          // A stale fallback cache from a previous session is never read here, but
          // drop it so it cannot grow unbounded once the room is indexed.
          liveScanCache.delete(liveCacheKey(userId, room.roomId, names));

          const client = getMessageIndexClient();
          await client.init(userId);
          if (!activeRef.current) return;

          if (includeNames && !canSearchMentionNames(names)) {
            const key = liveCacheKey(userId, room.roomId, names);
            if (!indexedProgressRef.current) {
              const cached = indexedScanCache.get(key);
              // Resume a partially refreshed head, or revalidate new messages on reopen.
              indexedProgressRef.current = cached
                ? reopenIndexedMentions(cached)
                : emptyIndexedMentionProgress();
            }
            const progress = await advanceIndexedMentions(
              indexedProgressRef.current,
              (cursor, newerThan, version, scannedFrom) =>
                client.scanMentions(room.roomId, count, cursor, newerThan, version, scannedFrom),
              (content) => matchesRecentMention(content, userId, names),
              userId,
              () => activeRef.current
            );
            if (!progress || !activeRef.current) return;
            const status = await client.getRoomStatus(room.roomId);
            if (!activeRef.current) return;
            indexedProgressRef.current = progress;
            indexedScanCache.set(key, progress);
            // Keep the cache bounded across rooms/name changes.
            if (indexedScanCache.size > 32)
              indexedScanCache.delete(indexedScanCache.keys().next().value!);
            mentionsRef.current = progress.mentions;
            scanProgressRef.current += 1;
            hasMoreRef.current = progress.refreshing || progress.hasOlder;
            setState((current) => ({
              ...current,
              loading: false,
              loadingMore: false,
              hasMore: hasMoreRef.current,
              incomplete: !(status?.isBackwardComplete ?? false),
              roomIndexStatus: status,
              mentions: progress.mentions,
              scannedMessageCount: progress.scanned,
              oldestScannedTs: progress.oldestTs,
              fallbackActive: false,
            }));
            return;
          }

          const [status, result] = await Promise.all([
            client.getRoomStatus(room.roomId),
            client.mentionPage(
              room.roomId,
              names,
              PAGE_SIZE,
              resultCursorRef.current,
              controller.signal
            ),
          ]);
          if (!activeRef.current) return;
          commitMentions(result.mentions);
          resultCursorRef.current = result.cursor ?? resultCursorRef.current;
          hasMoreRef.current = result.hasMore;
          setState((current) => ({
            ...current,
            indexedResults: true,
            loading: false,
            loadingMore: false,
            hasMore: result.hasMore,
            incomplete: !(status?.isBackwardComplete ?? false),
            roomIndexStatus: status,
            mentions: mentionsRef.current,
            fallbackActive: false,
          }));
          return;
        }

        // Live scan: unencrypted rooms, and encrypted rooms with no usable index.
        //
        // The scanned history is modeled as ONE contiguous interval: `topEventId`
        // is its newest event and `tailToken` is the backward pagination token at
        // its bottom. New messages extend the top; explicit scans extend the
        // bottom. When the SDK drops/resets the live timeline (e.g. a `limited`
        // sync after a long absence) a gap can open above the interval — so every
        // scan first HEALS that gap (pages down from the live edge until it
        // reconnects with the old top) before extending deeper. This guarantees the
        // scanned range becomes continuous again through scanning alone; a refresh
        // is never required.
        const key = liveCacheKey(userId, room.roomId, names);
        if (!hydratedRef.current) {
          hydratedRef.current = true;
          const cached = liveScanCache.get(key);
          if (cached) {
            scannedIdsRef.current = new Set(cached.scannedIds);
            mentionsRef.current = [...cached.mentions];
            tailTokenRef.current = cached.tailToken;
            topEventIdRef.current = cached.topEventId;
            healTokenRef.current = cached.healToken;
            pendingTopRef.current = cached.pendingTopEventId;
            decryptionFailuresRef.current = cached.decryptionFailures;
            oldestScannedTsRef.current = cached.oldestScannedTs;
          }
        }

        // Persist a consistent snapshot after every commit. `scannedIds` is copied
        // because it is mutated in place while scanning — storing the live
        // reference would let the cache's scanned set race ahead of its mentions if
        // a scan is interrupted, marking events "seen" with their mentions never
        // saved. Persisting after each commit keeps partial progress on a closed
        // menu instead of dropping it.
        const persist = () => {
          liveScanCache.set(key, {
            mentions: mentionsRef.current,
            scannedIds: new Set(scannedIdsRef.current),
            tailToken: tailTokenRef.current,
            topEventId: topEventIdRef.current,
            healToken: healTokenRef.current,
            pendingTopEventId: pendingTopRef.current,
            decryptionFailures: decryptionFailuresRef.current,
            oldestScannedTs: oldestScannedTsRef.current,
          });
        };

        const crypto = isEncrypted ? mx.getCrypto() : null;
        const processEvents = async (events: MatrixEvent[]): Promise<RoomMentionItem[]> => {
          const found: RoomMentionItem[] = [];
          for (const event of events) {
            const id = event.getId();
            if (!activeRef.current) throw new Error('Mention scan cancelled');
            if (!id || scannedIdsRef.current.has(id)) continue;
            scannedIdsRef.current.add(id);

            // Track how far back we've reached, across every scanned event (mention
            // or not, decryptable or not), for the time-depth readout.
            const ts = event.getTs();
            if (
              ts &&
              (oldestScannedTsRef.current === undefined || ts < oldestScannedTsRef.current)
            ) {
              oldestScannedTsRef.current = ts;
            }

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

            const mention = getMentionFromEvent(event, userId, names);
            if (mention) found.push(mention);
          }
          return found;
        };

        // Fetch one backward page from `token`, scan it, and return the raw chunk
        // (kept raw so the heal phase can detect a specific event id) plus the
        // token to continue from (undefined once history is exhausted).
        const pageBackward = async (token: string, limit: number) => {
          const response = (await mx.createMessagesRequest(
            room.roomId,
            token,
            limit,
            Direction.Backward,
            undefined
          )) as { chunk?: unknown[]; end?: string };
          const chunk = response.chunk ?? [];
          commitMentions(
            await processEvents(
              chunk.map((raw) => new MatrixEvent({ ...(raw as any), room_id: room.roomId }))
            )
          );
          return { chunk, end: chunk.length === 0 ? undefined : response.end ?? undefined };
        };

        // 1) Scan the in-memory live window (cheap; already decrypted). This always
        //    surfaces the most recent mentions, even on a fast reopen.
        const liveTimeline = room.getLiveTimeline();
        const liveEvents = liveTimeline.getEvents();
        const liveIds = liveEvents
          .map((event) => event.getId())
          .filter((id): id is string => Boolean(id));
        const liveNewestId = liveIds.length > 0 ? liveIds[liveIds.length - 1] : undefined;
        const liveBackToken = liveTimeline.getPaginationToken(Direction.Backward) ?? undefined;

        const liveUnscanned = liveEvents
          .slice()
          .reverse()
          .filter((event) => {
            const id = event.getId();
            return Boolean(id) && !scannedIdsRef.current.has(id as string);
          });
        commitMentions(await processEvents(liveUnscanned));

        // 2) Reconcile the interval's top edge with the live edge.
        const prevTopId = topEventIdRef.current;
        if (prevTopId === undefined) {
          // First scan ever: the interval is exactly the live window; the deep
          // frontier begins just below it.
          topEventIdRef.current = liveNewestId;
          tailTokenRef.current = liveBackToken;
          healTokenRef.current = undefined;
          pendingTopRef.current = undefined;
        } else if (liveNewestId !== undefined && liveIds.includes(prevTopId)) {
          // The live window still contains our top → still contiguous; just move
          // the top up to the newest live event.
          topEventIdRef.current = liveNewestId;
          healTokenRef.current = undefined;
          pendingTopRef.current = undefined;
        } else if (
          healTokenRef.current === undefined &&
          liveBackToken &&
          liveNewestId !== undefined
        ) {
          // The live window is disconnected from the interval: unscanned messages
          // sit between them (the live timeline was reset after a long absence).
          // Begin bridging from just below the current live window; `pendingTop` is
          // the edge we will claim once the bridge reaches the old top.
          healTokenRef.current = liveBackToken;
          pendingTopRef.current = liveNewestId;
        }
        persist();

        // Budget governs only network paging; the live-window scan above is free.
        let budget = count;

        // 3) Heal: bridge any gap between the live edge and the old top BEFORE
        //    going deeper, so a scan always makes the range continuous first.
        //    Resumes across scans via `healToken`, and runs even on a reopen (so a
        //    gap can never strand previous mentions behind a refresh) — bounded by
        //    the budget, so a huge gap heals over several scans.
        while (activeRef.current && budget > 0 && healTokenRef.current) {
          const { chunk, end } = await pageBackward(healTokenRef.current, budget);
          budget -= chunk.length;
          const reconnected =
            chunk.length === 0 ||
            (prevTopId !== undefined &&
              chunk.some((raw) => (raw as { event_id?: string }).event_id === prevTopId));
          if (reconnected) {
            // Bridged: the gap is now part of the interval, whose top becomes the
            // live edge captured when this heal began.
            topEventIdRef.current = pendingTopRef.current ?? topEventIdRef.current;
            healTokenRef.current = undefined;
            pendingTopRef.current = undefined;
          } else {
            healTokenRef.current = end;
          }
          persist();
        }

        // 4) Extend deeper history from the tail frontier — only on an explicit
        //    scan (`extend`) and only once the range is continuous (no pending
        //    heal), so reopens stay fast and the scanned count does not creep up.
        while (
          activeRef.current &&
          extend &&
          budget > 0 &&
          !healTokenRef.current &&
          tailTokenRef.current
        ) {
          const { chunk, end } = await pageBackward(tailTokenRef.current, budget);
          budget -= chunk.length;
          tailTokenRef.current = end;
          persist();
        }

        const hasMore = healTokenRef.current !== undefined || tailTokenRef.current !== undefined;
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
          oldestScannedTs: oldestScannedTsRef.current,
        }));
      } catch (err) {
        if (!activeRef.current || controller.signal.aborted) return;
        setState((current) => ({
          ...current,
          loading: false,
          loadingMore: false,
          error: err instanceof Error ? err.message : 'Failed to load mentions.',
        }));
      } finally {
        if (requestAbortRef.current === controller) requestAbortRef.current = undefined;
        loadingRef.current = false;
      }
    },
    [commitMentions, isEncrypted, mx, resolveMode, room, userId, names, includeNames]
  );

  const stopAutoScan = useCallback(() => {
    autoScanRef.current = false;
    setAutoScanning(false);
  }, []);

  // Scan batch after batch until a new mention turns up, history is exhausted,
  // or the user stops it. Progress is tracked via the scanned-id count so the
  // loop bails out (instead of spinning) if a `loadMore` makes no headway —
  // e.g. it short-circuited because another scan was already running.
  //
  // The batch size adapts: since every iteration here is a miss (we break on the
  // first new mention), it grows through empty stretches to cut round-trips, but
  // halves after any slow page so a struggling server doesn't stall the scan. It
  // never drops below HISTORY_BATCH_SIZE or exceeds SCAN_MAX_BATCH.
  const startAutoScan = useCallback(async () => {
    if (autoScanRef.current) return;
    autoScanRef.current = true;
    setAutoScanning(true);
    let batch = HISTORY_BATCH_SIZE;
    try {
      while (autoScanRef.current && hasMoreRef.current) {
        const beforeMentions = mentionsRef.current.length;
        const beforeScanned = scannedIdsRef.current.size + scanProgressRef.current;
        const startedAt = Date.now();
        await loadMore(batch);
        const elapsed = Date.now() - startedAt;
        if (mentionsRef.current.length > beforeMentions) break;
        if (scannedIdsRef.current.size + scanProgressRef.current === beforeScanned) break;
        batch =
          elapsed > SCAN_SLOW_MS
            ? Math.max(HISTORY_BATCH_SIZE, Math.floor(batch / 2))
            : Math.min(SCAN_MAX_BATCH, batch * 2);
      }
    } finally {
      autoScanRef.current = false;
      setAutoScanning(false);
    }
  }, [loadMore]);

  // Halt any in-flight auto-scan when the menu unmounts.
  useEffect(
    () => () => {
      autoScanRef.current = false;
    },
    []
  );

  useEffect(() => {
    resetState();
  }, [resetState, room.roomId, names]);

  useEffect(() => {
    if (!userId) {
      setState({
        mentions: [],
        indexedResults: false,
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

    // Extend deeper history only on the first open of this room (no cache yet).
    // Reopens still scan the live window and heal any gap, but skip the deep
    // extend — so a normal reopen stays instant and the scanned count does not
    // creep up, while a gap opened during an absence is still bridged on open.
    const seeded = liveScanCache.has(liveCacheKey(userId, room.roomId, names));
    loadMore(HISTORY_BATCH_SIZE, !seeded).catch(() => undefined);
  }, [loadMore, room.roomId, userId, names]);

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
