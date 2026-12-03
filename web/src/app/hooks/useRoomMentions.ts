import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAccount, useCommand } from '../../backend/hooks';
import { EventItem, FoundMention } from '../../backend/protocol.gen';
import { MentionScan, emptyScan, forgetFound, runScan, takePage } from './mentionScan';
import { useSearchIndexState } from '../features/message-search/searchIndex';
import { mentionSearches, nextIndexedMentions } from './indexedMentions';
import { matchesRecentMention } from '../notifications/mentions';

const HISTORY_BATCH_SIZE = 100;
// Adaptive auto-scan bounds: the batch grows through empty stretches but never
// exceeds SCAN_MAX_BATCH (large pages get slow/flaky server-side), and backs off
// — halving, floored at HISTORY_BATCH_SIZE — after any batch slower than SCAN_SLOW_MS.
const SCAN_MAX_BATCH = 1500;
const SCAN_SLOW_MS = 4000;

type RoomMentionsState = {
  /** Where the mentions are, newest first; each is read with `readMention`. */
  mentions: FoundMention[];
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  error?: string;
  /** True when the mentions come from the search index, newest first, page by page. */
  indexedResults: boolean;
  /** True while the index does not hold the room's whole history yet. */
  incomplete: boolean;
  scannedMessageCount: number;
  /** True when an encrypted room is scanned live, without an index. */
  fallbackActive: boolean;
  decryptionFailures: number;
  /** When the oldest event scanned so far was sent: how far back the scan reached. */
  oldestScannedTs?: number;
  /** Changes when what was found may read differently: cards read again. */
  changes: number;
};

/**
 * The scans of rooms, kept while the app runs so that opening the menu again
 * goes on from where it stopped: where mentions are and how far the scan got,
 * never what a message says. Keyed by account, room and kind of scan.
 */
export const liveScanCache = new Map<string, MentionScan>();
/** How many rooms' scans are kept; the least recently used goes first. */
const LIVE_SCAN_ROOMS = 32;
export const liveCacheKey = (account: string, roomId: string, names: boolean) =>
  JSON.stringify([account, roomId, names]);
export const keepScan = (key: string, scan: MentionScan) => {
  liveScanCache.delete(key);
  liveScanCache.set(key, scan);
  if (liveScanCache.size > LIVE_SCAN_ROOMS) {
    const oldest = liveScanCache.keys().next().value;
    if (oldest !== undefined) liveScanCache.delete(oldest);
  }
};

/** Forgets the scans of an account that was signed out. */
export const forgetMentionScans = (account: string): void => {
  Array.from(liveScanCache.keys())
    .filter((key) => (JSON.parse(key) as unknown[])[0] === account)
    .forEach((key) => liveScanCache.delete(key));
};

type RoomMentionsControls = {
  loadMore: (count?: number, extend?: boolean) => Promise<void>;
  /** True while "scan until a new mention is found" is running. */
  autoScanning: boolean;
  startAutoScan: () => Promise<void>;
  stopAutoScan: () => void;
  /**
   * One mention as it reads now, or null once it no longer mentions the
   * user; it then leaves the list.
   */
  readMention: (eventId: string) => Promise<EventItem | null>;
};

const initialState = (encrypted: boolean): RoomMentionsState => ({
  mentions: [],
  loading: true,
  loadingMore: false,
  hasMore: true,
  indexedResults: false,
  incomplete: false,
  scannedMessageCount: 0,
  fallbackActive: encrypted,
  decryptionFailures: 0,
  changes: 0,
});

/**
 * The messages of others in a room that mention the user, found by looking
 * back through the room's history: by their user ID, and with `includeNames`
 * by their display name in the room or user name as well, as the backend
 * knows them when it looks. An encrypted room picked for indexing has them
 * read from the backend's search index instead, history included.
 */
export function useRoomMentions(
  roomId: string,
  encrypted: boolean,
  includeNames: boolean
): RoomMentionsState & RoomMentionsControls {
  const account = useAccount();
  const command = useCommand();
  const key = liveCacheKey(account, roomId, includeNames);
  const indexState = useSearchIndexState();
  const indexedRoom =
    encrypted && indexState?.enabled && indexState.unavailable === undefined
      ? indexState.rooms.find((room) => room.roomId === roomId && room.picked)
      : undefined;
  // Whether the room is read from the index is known once the index says.
  const indexKnown = !encrypted || indexState !== undefined;
  const indexedRoomRef = useRef(indexedRoom);
  indexedRoomRef.current = indexedRoom;
  // Decided at the first page of a menu session, and kept for it.
  const useIndexRef = useRef<boolean | undefined>(undefined);
  const indexCursorsRef = useRef<Array<string | null | undefined>>([]);
  const indexNamesRef = useRef<string[] | undefined>(undefined);

  // The backend stops this menu's look at the history when it closes.
  const scanName = useMemo(
    () => `mentions-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
    []
  );
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
      command('room.stopMentions', { scan: scanName }).catch(() => undefined);
    };
  }, [command, scanName]);

  const [state, setState] = useState<RoomMentionsState>(() => initialState(false));

  const scanRef = useRef<MentionScan>(undefined);
  const loadingRef = useRef(false);
  // Mirrors `state.hasMore` so the auto-scan loop can read it synchronously
  // between iterations without depending on a re-render.
  const hasMoreRef = useRef(true);
  // Set while "scan until a new mention is found" is running.
  const autoScanRef = useRef(false);
  const [autoScanning, setAutoScanning] = useState(false);

  const show = useCallback(
    (scan: MentionScan, extra: Partial<RoomMentionsState> = {}) => {
      if (!activeRef.current) return;
      setState((current) => ({
        ...current,
        mentions: scan.found,
        scannedMessageCount: scan.scanned,
        decryptionFailures: scan.decryptionFailures,
        oldestScannedTs: scan.oldestScannedTs,
        changes: scan.changes,
        fallbackActive: encrypted && !useIndexRef.current,
        ...extra,
      }));
    },
    [encrypted]
  );

  /** Whether the last scan got anywhere, for the auto-scan. */
  const movedRef = useRef(true);

  const loadMore = useCallback(
    async (count: number = HISTORY_BATCH_SIZE, extend = true) => {
      if (loadingRef.current || !activeRef.current) return;
      loadingRef.current = true;
      setState((current) => ({
        ...current,
        error: undefined,
        loadingMore: !current.loading,
      }));
      useIndexRef.current ??= indexedRoomRef.current !== undefined;
      if (useIndexRef.current) {
        // From the index: the next page of each search, matched again as
        // the backend matches; what was found is kept for this menu only.
        const scan = scanRef.current ?? emptyScan();
        try {
          indexNamesRef.current ??= includeNames
            ? await command('room.mentionNames', { roomId })
            : [];
          const names = indexNamesRef.current;
          const { found, hasMore } = await nextIndexedMentions(
            mentionSearches(roomId, names),
            indexCursorsRef.current,
            (params) => command('search.messages', params),
            account,
            (content) => matchesRecentMention(content, account, names),
            Math.min(count, 100)
          );
          takePage(scan, {
            found: found.map((mention) => ({
              eventId: mention.eventId,
              ts: mention.originServerTs,
            })),
            scanned: 0,
            undecryptable: 0,
            reached: false,
            changed: [],
            names,
          });
          scanRef.current = scan;
          movedRef.current = found.length > 0;
          hasMoreRef.current = hasMore;
          show(scan, {
            loading: false,
            loadingMore: false,
            hasMore,
            indexedResults: true,
            incomplete: indexedRoomRef.current?.history !== 'complete',
            fallbackActive: false,
          });
        } catch (err) {
          movedRef.current = false;
          show(scan, {
            loading: false,
            loadingMore: false,
            indexedResults: true,
            fallbackActive: false,
            error: err instanceof Error ? err.message : 'Failed to load mentions.',
          });
        } finally {
          loadingRef.current = false;
        }
        return;
      }
      // Work on a copy and put it in the cache after every page, so that a
      // closed menu keeps what was scanned so far.
      const scan: MentionScan = { ...(scanRef.current ?? liveScanCache.get(key) ?? emptyScan()) };
      const persist = (current: MentionScan) => {
        scanRef.current = { ...current };
        keepScan(key, scanRef.current);
      };
      try {
        const { hasMore, moved } = await runScan(
          scan,
          (page) =>
            command('room.mentions', { roomId, names: includeNames, scan: scanName, ...page }),
          {
            budget: count,
            extend,
            active: () => activeRef.current,
            progress: (current) => {
              persist(current);
              show(current);
            },
          }
        );
        movedRef.current = moved;
        hasMoreRef.current = hasMore;
        persist(scan);
        show(scan, { loading: false, loadingMore: false, hasMore });
      } catch (err) {
        movedRef.current = false;
        show(scan, {
          loading: false,
          loadingMore: false,
          error: err instanceof Error ? err.message : 'Failed to load mentions.',
        });
      } finally {
        loadingRef.current = false;
      }
    },
    [account, command, includeNames, key, roomId, scanName, show]
  );

  // Each mention read once per change of what was found, while the menu is
  // open: a card scrolled away and back is not read again.
  const readsRef = useRef(new Map<string, Promise<EventItem | null>>());
  const readsChangesRef = useRef(state.changes);
  const readMention = useCallback(
    (eventId: string) => {
      if (readsChangesRef.current !== state.changes) {
        readsChangesRef.current = state.changes;
        readsRef.current.clear();
      }
      const known = readsRef.current.get(eventId);
      if (known) return known;
      const read = command('room.mention', { roomId, eventId, names: includeNames }).then(
        ({ item }) => {
          if (item) return item;
          // No mention any more: it leaves the list, and what is kept.
          const scan = scanRef.current;
          if (scan) {
            forgetFound(scan, eventId);
            if (!useIndexRef.current) keepScan(key, scan);
            show(scan);
          }
          return null;
        }
      );
      readsRef.current.set(eventId, read);
      read.catch(() => readsRef.current.delete(eventId));
      return read;
    },
    [command, roomId, includeNames, key, show, state.changes]
  );

  const stopAutoScan = useCallback(() => {
    autoScanRef.current = false;
    setAutoScanning(false);
  }, []);

  // Scan batch after batch until a new mention turns up, history is exhausted,
  // the scan stops getting anywhere, or the user stops it.
  //
  // The batch size adapts: since every iteration here is a miss (we break on the
  // first new mention), it grows through empty stretches to cut round-trips, but
  // halves after any slow batch so a struggling server doesn't stall the scan. It
  // never drops below HISTORY_BATCH_SIZE or exceeds SCAN_MAX_BATCH.
  const startAutoScan = useCallback(async () => {
    if (autoScanRef.current) return;
    autoScanRef.current = true;
    setAutoScanning(true);
    let batch = HISTORY_BATCH_SIZE;
    try {
      while (autoScanRef.current && hasMoreRef.current) {
        const before = new Set(scanRef.current?.found.map((found) => found.eventId));
        const startedAt = Date.now();
        // eslint-disable-next-line no-await-in-loop
        await loadMore(batch);
        const elapsed = Date.now() - startedAt;
        if (scanRef.current?.found.some((found) => !before.has(found.eventId))) break;
        if (!movedRef.current) break;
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
    // Go on from what an earlier opening of the menu scanned: where its
    // mentions are, each read anew. Extend deeper history only on the first
    // open of this room (no cache yet). Reopens still scan what arrived
    // since and heal any gap, but skip the deep extend — so a normal reopen
    // stays quick and the scanned count does not creep up.
    if (!indexKnown) return;
    useIndexRef.current = undefined;
    indexCursorsRef.current = [];
    indexNamesRef.current = undefined;
    const cached = indexedRoomRef.current ? undefined : liveScanCache.get(key);
    if (cached) keepScan(key, cached);
    scanRef.current = cached ? { ...cached } : undefined;
    readsRef.current.clear();
    hasMoreRef.current = true;
    autoScanRef.current = false;
    setAutoScanning(false);
    const live = encrypted && !indexedRoomRef.current;
    setState(
      cached
        ? {
            ...initialState(live),
            mentions: cached.found,
            scannedMessageCount: cached.scanned,
            decryptionFailures: cached.decryptionFailures,
            oldestScannedTs: cached.oldestScannedTs,
            changes: cached.changes,
          }
        : initialState(live)
    );
    loadMore(HISTORY_BATCH_SIZE, !cached).catch(() => undefined);
  }, [encrypted, key, loadMore, indexKnown]);

  return useMemo(
    () => ({
      ...state,
      loadMore,
      autoScanning,
      startAutoScan,
      stopAutoScan,
      readMention,
    }),
    [state, loadMore, autoScanning, startAutoScan, stopAutoScan, readMention]
  );
}
