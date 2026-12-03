import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAccount, useCommand } from '../../backend/hooks';
import { EventItem, FoundMention } from '../../backend/protocol.gen';
import {
  MentionScan,
  ScanStep,
  emptyScan,
  forgetFound,
  runScan,
  scanUntilFound,
  takePage,
} from './mentionScan';
import { useSearchIndexState } from '../features/message-search/searchIndex';
import {
  IndexedMentionsState,
  emptyIndexedMentions,
  mentionSearches,
  nextIndexedMentionsInOrder,
  searchableName,
} from './indexedMentions';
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
  loadMore: (count?: number, extend?: boolean) => Promise<ScanStep>;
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

const initialState = (live: boolean): RoomMentionsState => ({
  mentions: [],
  loading: true,
  loadingMore: false,
  hasMore: true,
  indexedResults: false,
  incomplete: false,
  scannedMessageCount: 0,
  fallbackActive: live,
  decryptionFailures: 0,
});

const sameNames = (a: string[] | undefined, b: string[]): boolean =>
  a !== undefined && a.length === b.length && a.every((name, index) => name === b[index]);

const noStep: ScanStep = { moved: false, found: false, hasMore: true };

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
  const indexSearchRef = useRef<IndexedMentionsState>(emptyIndexedMentions());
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
  // The scan in flight: a call while it runs waits for it.
  const inFlightRef = useRef<Promise<ScanStep>>(undefined);
  // Set while "scan until a new mention is found" is running.
  const autoScanRef = useRef(false);
  const [autoScanning, setAutoScanning] = useState(false);

  // Cards read while the menu is open, by event; dropped to be read again.
  const readsRef = useRef(new Map<string, Promise<EventItem | null>>());
  const [readVersion, setReadVersion] = useState(0);
  const readAgain = useCallback((eventIds: string[] | 'all') => {
    if (eventIds === 'all') readsRef.current.clear();
    else eventIds.forEach((eventId) => readsRef.current.delete(eventId));
    setReadVersion((version) => version + 1);
  }, []);
  const seenChangesRef = useRef(0);

  const show = useCallback(
    (scan: MentionScan, extra: Partial<RoomMentionsState> = {}) => {
      if (!activeRef.current) return;
      if (scan.changes !== seenChangesRef.current) {
        // A page said what was found may read differently.
        seenChangesRef.current = scan.changes;
        readAgain('all');
      }
      setState((current) => ({
        ...current,
        mentions: scan.found,
        scannedMessageCount: scan.scanned,
        decryptionFailures: scan.decryptionFailures,
        oldestScannedTs: scan.oldestScannedTs,
        fallbackActive: encrypted && !useIndexRef.current,
        ...extra,
      }));
    },
    [encrypted, readAgain]
  );

  /** The next page of the index's mentions; restarts when the names change. */
  const indexPage = useCallback(
    async (count: number): Promise<ScanStep> => {
      const names = includeNames ? await command('room.mentionNames', { roomId }) : [];
      if (!sameNames(indexNamesRef.current, names)) {
        // Renamed: what was found matched names that no longer count.
        indexNamesRef.current = names;
        indexSearchRef.current = emptyIndexedMentions();
        scanRef.current = emptyScan();
        readAgain('all');
      }
      const scan = scanRef.current ?? emptyScan();
      const before = new Set(scan.found.map((found) => found.eventId));
      const { found, hasMore } = await nextIndexedMentionsInOrder(
        mentionSearches(roomId, names),
        indexSearchRef.current,
        (params) => command('search.messages', params),
        account,
        (content) => matchesRecentMention(content, account, names),
        Math.min(count, 100)
      );
      takePage(scan, {
        found: found.map((mention) => ({ eventId: mention.eventId, ts: mention.originServerTs })),
        scanned: 0,
        undecryptable: 0,
        reached: false,
        changed: [],
        names,
      });
      scanRef.current = scan;
      show(scan, {
        loading: false,
        loadingMore: false,
        hasMore,
        indexedResults: true,
        incomplete: indexedRoomRef.current?.history !== 'complete',
        fallbackActive: false,
      });
      return {
        moved: found.length > 0,
        found: scan.found.some((mention) => !before.has(mention.eventId)),
        hasMore,
      };
    },
    [account, command, includeNames, readAgain, roomId, show]
  );

  /** A scan of the room's history from the homeserver. */
  const livePage = useCallback(
    async (count: number, extend: boolean): Promise<ScanStep> => {
      // Work on a copy and put it in the cache after every page, so that a
      // closed menu keeps what was scanned so far.
      const scan: MentionScan = { ...(scanRef.current ?? liveScanCache.get(key) ?? emptyScan()) };
      const before = new Set(scan.found.map((found) => found.eventId));
      const persist = (current: MentionScan) => {
        scanRef.current = { ...current };
        keepScan(key, scanRef.current);
      };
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
      persist(scan);
      show(scan, { loading: false, loadingMore: false, hasMore });
      return {
        moved,
        found: scan.found.some((mention) => !before.has(mention.eventId)),
        hasMore,
      };
    },
    [command, includeNames, key, roomId, scanName, show]
  );

  const loadMore = useCallback(
    (count: number = HISTORY_BATCH_SIZE, extend = true): Promise<ScanStep> => {
      // One scan at a time: a call while one runs gets that one's result.
      if (inFlightRef.current) return inFlightRef.current;
      if (!activeRef.current) return Promise.resolve(noStep);
      setState((current) => ({ ...current, error: undefined, loadingMore: !current.loading }));
      useIndexRef.current ??= indexedRoomRef.current !== undefined;
      const run = (useIndexRef.current ? indexPage(count) : livePage(count, extend)).catch(
        (err): ScanStep => {
          const scan = scanRef.current ?? emptyScan();
          show(scan, {
            loading: false,
            loadingMore: false,
            indexedResults: useIndexRef.current === true,
            error: err instanceof Error ? err.message : 'Failed to load mentions.',
          });
          return { ...noStep, hasMore: state.hasMore };
        }
      );
      const inFlight = run.finally(() => {
        inFlightRef.current = undefined;
      });
      inFlightRef.current = inFlight;
      return inFlight;
    },
    [indexPage, livePage, show, state.hasMore]
  );

  const readMention = useCallback(
    (eventId: string) => {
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
          }
          show(scan ?? emptyScan());
          return null;
        }
      );
      readsRef.current.set(eventId, read);
      read.catch(() => readsRef.current.delete(eventId));
      return read;
    },
    // `readVersion` gives the cards a new function to read with when they
    // are to read again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [command, roomId, includeNames, key, show, readVersion]
  );

  const stopAutoScan = useCallback(() => {
    autoScanRef.current = false;
    setAutoScanning(false);
  }, []);

  // Scan batch after batch until a new mention turns up, history is exhausted,
  // a batch gets nowhere, or the user stops it. Turned on while a scan runs,
  // it starts with the result of that scan.
  const startAutoScan = useCallback(async () => {
    if (autoScanRef.current) return;
    autoScanRef.current = true;
    setAutoScanning(true);
    try {
      await scanUntilFound(
        (batch) => loadMore(batch),
        () => autoScanRef.current && activeRef.current,
        { smallest: HISTORY_BATCH_SIZE, largest: SCAN_MAX_BATCH, slowMs: SCAN_SLOW_MS }
      );
    } finally {
      autoScanRef.current = false;
      if (activeRef.current) setAutoScanning(false);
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
    if (!indexKnown) return undefined;
    // A name the index cannot look up is scanned for, as v1.9.3 did.
    useIndexRef.current = undefined;
    indexSearchRef.current = emptyIndexedMentions();
    indexNamesRef.current = undefined;
    const cached = indexedRoomRef.current ? undefined : liveScanCache.get(key);
    if (cached) keepScan(key, cached);
    scanRef.current = cached ? { ...cached } : undefined;
    seenChangesRef.current = cached?.changes ?? 0;
    readsRef.current.clear();
    autoScanRef.current = false;
    setAutoScanning(false);
    let cancelled = false;
    const start = async () => {
      if (indexedRoomRef.current && includeNames) {
        const names = await command('room.mentionNames', { roomId }).catch(() => []);
        if (!names.every(searchableName)) useIndexRef.current = false;
      }
      if (cancelled) return;
      useIndexRef.current ??= indexedRoomRef.current !== undefined;
      const live = !useIndexRef.current;
      setState(
        cached
          ? {
              ...initialState(encrypted && live),
              mentions: cached.found,
              scannedMessageCount: cached.scanned,
              decryptionFailures: cached.decryptionFailures,
              oldestScannedTs: cached.oldestScannedTs,
            }
          : initialState(encrypted && live)
      );
      await loadMore(HISTORY_BATCH_SIZE, !cached);
    };
    start().catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // `loadMore` changes with the state it reads; the session starts once
    // per room, kind of scan and index decision.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [encrypted, key, indexKnown]);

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
