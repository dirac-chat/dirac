/* eslint-disable no-await-in-loop, no-restricted-syntax, no-continue */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Direction, EventType, MatrixEvent, Room } from 'matrix-js-sdk';
import type { CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { useMatrixClient } from './useMatrixClient';
import { getMxIdLocalPart } from '../utils/matrix';
import { matchesRecentMention } from '../notifications/mentions';
import { getNotificationDisplayName } from '../notifications/displayName';
import { useCommand } from '../../backend/hooks';
import { useSearchIndexState } from '../features/message-search/searchIndex';
import { mentionSearches, nextIndexedMentions } from './indexedMentions';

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

const POLL_START_TYPES = new Set(['m.poll.start', 'org.matrix.msc3381.poll.start']);

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const getMentionFromEvent = (
  event: MatrixEvent,
  myUserId: string,
  names: string[]
): RoomMentionItem | null => {
  const type = event.getType();
  const eventId = event.getId();
  if (
    !eventId ||
    event.isRedacted() ||
    event.getSender() === myUserId ||
    (type !== EventType.RoomMessage && type !== EventType.Sticker && !POLL_START_TYPES.has(type))
  )
    return null;
  // An edit counts as what it says now.
  const content = event.getContent() as Record<string, unknown>;
  const effectiveContent = asRecord(content['m.new_content']) ?? content;
  if (!matchesRecentMention(effectiveContent, myUserId, names)) return null;
  return { eventId, originServerTs: event.getTs() };
};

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
  const userId = mx.getUserId();
  const isEncrypted = room.hasEncryptionStateEvent();
  const command = useCommand();
  // An encrypted room picked for indexing has its mentions read from the
  // backend's index, history included; any other room is scanned live.
  const indexState = useSearchIndexState();
  const indexedRoom =
    isEncrypted && indexState?.enabled && indexState.unavailable === undefined
      ? indexState.rooms.find((r) => r.roomId === room.roomId && r.picked)
      : undefined;
  // Whether the room is read from the index is known once the index says.
  const indexKnown = !isEncrypted || indexState !== undefined;
  const indexedRoomRef = useRef(indexedRoom);
  indexedRoomRef.current = indexedRoom;
  // Decided at the first page of a menu session, and kept for it.
  const useIndexRef = useRef<boolean | undefined>(undefined);
  const indexCursorsRef = useRef<Array<string | null | undefined>>([]);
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
  const scanProgressRef = useRef(0);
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
    scanProgressRef.current = 0;
    hydratedRef.current = false;
    useIndexRef.current = undefined;
    indexCursorsRef.current = [];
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
        useIndexRef.current ??= indexedRoomRef.current !== undefined;
        if (useIndexRef.current) {
          const { found, hasMore } = await nextIndexedMentions(
            mentionSearches(room.roomId, names),
            indexCursorsRef.current,
            (params) => command('search.messages', params),
            userId,
            (content) => matchesRecentMention(content, userId, names),
            Math.min(count, 100)
          );
          if (!activeRef.current) return;
          commitMentions(found);
          hasMoreRef.current = hasMore;
          scanProgressRef.current += 1;
          setState((current) => ({
            ...current,
            loading: false,
            loadingMore: false,
            hasMore,
            indexedResults: true,
            incomplete: indexedRoomRef.current?.history !== 'complete',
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
    [commitMentions, command, isEncrypted, mx, room, userId, names]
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
    if (!indexKnown) return;
    const seeded = liveScanCache.has(liveCacheKey(userId, room.roomId, names));
    loadMore(HISTORY_BATCH_SIZE, !seeded).catch(() => undefined);
  }, [loadMore, room.roomId, userId, names, indexKnown]);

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
