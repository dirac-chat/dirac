import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAccount, useCommand } from '../../backend/hooks';
import { EventItem } from '../../backend/protocol.gen';

const HISTORY_BATCH_SIZE = 100;
// Adaptive auto-scan bounds: the batch grows through empty stretches but never
// exceeds SCAN_MAX_BATCH (large pages get slow/flaky server-side), and backs off
// — halving, floored at HISTORY_BATCH_SIZE — after any batch slower than SCAN_SLOW_MS.
const SCAN_MAX_BATCH = 1500;
const SCAN_SLOW_MS = 4000;
/** The most events one request asks the homeserver for. */
const PAGE_LIMIT = 1000;

type RoomMentionsState = {
  /** Newest first. */
  mentions: EventItem[];
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  error?: string;
  scannedMessageCount: number;
  /** True when an encrypted room is scanned live, without an index. */
  fallbackActive: boolean;
  decryptionFailures: number;
  /** When the oldest event scanned so far was sent: how far back the scan reached. */
  oldestScannedTs?: number;
};

/**
 * What a room's scan found and how far it got, kept while the app runs so
 * that opening the menu again is instant. It holds what the backend handed
 * over for showing, keyed by account, room and kind of scan.
 *
 * The scanned history is ONE contiguous range: `topEventId` is its newest
 * event and `tailToken` where the history below it goes on. New messages
 * extend the top; explicit scans extend the bottom. When messages arrived
 * since the last scan, every scan first HEALS the gap from the newest end
 * down to the old top (`healToken`, `pendingTopEventId`) before it goes
 * deeper, so the range is continuous again through scanning alone.
 */
export type LiveScanCacheEntry = {
  mentions: EventItem[];
  scanned: number;
  tailToken: string | undefined;
  topEventId: string | undefined;
  healToken: string | undefined;
  pendingTopEventId: string | undefined;
  decryptionFailures: number;
  oldestScannedTs: number | undefined;
  /**
   * Messages a look at newer history found deleted, or edited not to
   * mention the user: an older page, which may hold them as they were, does
   * not bring them back.
   */
  gone: Set<string>;
};
export const liveScanCache = new Map<string, LiveScanCacheEntry>();
/** How many rooms' scans are kept; the least recently used goes first. */
const LIVE_SCAN_ROOMS = 32;
export const liveCacheKey = (
  account: string,
  roomId: string,
  names: boolean,
  displayName?: string
) => JSON.stringify([account, roomId, names, names ? displayName ?? null : null]);
export const keepScan = (key: string, entry: LiveScanCacheEntry) => {
  liveScanCache.delete(key);
  liveScanCache.set(key, entry);
  if (liveScanCache.size > LIVE_SCAN_ROOMS) {
    const oldest = liveScanCache.keys().next().value;
    if (oldest !== undefined) liveScanCache.delete(oldest);
  }
};

/** Forgets what was found for an account, whose messages may no longer be read. */
export const forgetMentionScans = (account: string): void => {
  Array.from(liveScanCache.keys())
    .filter((key) => (JSON.parse(key) as unknown[])[0] === account)
    .forEach((key) => liveScanCache.delete(key));
};

const byNewest = (a: EventItem, b: EventItem): number => {
  if (a.ts !== b.ts) return b.ts - a.ts;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
};

/**
 * What was found with a new page of mentions merged in, newest first. A
 * message the page has as gone leaves the list and is remembered in `gone`,
 * so that an older page (`deeper`), which may hold it as it was before, does
 * not bring it back; a newer page that has it again, edited back to mention
 * the user, does.
 */
export const mergeMentionPage = (
  mentions: EventItem[],
  gone: Set<string>,
  page: { mentions: EventItem[]; gone: string[] },
  deeper: boolean
): EventItem[] => {
  const keyOf = (m: EventItem) => m.eventId ?? m.id;
  page.gone.forEach((id) => gone.add(id));
  const byId = new Map(mentions.filter((m) => !gone.has(keyOf(m))).map((m) => [keyOf(m), m]));
  page.mentions.forEach((m) => {
    const id = keyOf(m);
    if (gone.has(id)) {
      if (deeper) return;
      gone.delete(id);
    }
    byId.set(id, m);
  });
  return Array.from(byId.values()).sort(byNewest);
};

type RoomMentionsControls = {
  loadMore: (count?: number, extend?: boolean) => Promise<void>;
  /** True while "scan until a new mention is found" is running. */
  autoScanning: boolean;
  startAutoScan: () => Promise<void>;
  stopAutoScan: () => void;
};

const initialState = (encrypted: boolean): RoomMentionsState => ({
  mentions: [],
  loading: true,
  loadingMore: false,
  hasMore: true,
  scannedMessageCount: 0,
  fallbackActive: encrypted,
  decryptionFailures: 0,
});

/**
 * The messages of others in a room that mention the user, found by looking
 * back through the room's history: by their user ID, and with `includeNames`
 * by their display name or user name as well. `displayName` is the user's
 * name in the room: what was found with names is kept for one name.
 */
export function useRoomMentions(
  roomId: string,
  encrypted: boolean,
  includeNames: boolean,
  displayName: string | undefined
): RoomMentionsState & RoomMentionsControls {
  const account = useAccount();
  const command = useCommand();
  const key = liveCacheKey(account, roomId, includeNames, displayName);

  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);

  const [state, setState] = useState<RoomMentionsState>(() => initialState(encrypted));

  const entryRef = useRef<LiveScanCacheEntry>(undefined);
  const loadingRef = useRef(false);
  // Mirrors `state.hasMore` so the auto-scan loop can read it synchronously
  // between iterations without depending on a re-render.
  const hasMoreRef = useRef(true);
  // Set while "scan until a new mention is found" is running.
  const autoScanRef = useRef(false);
  const [autoScanning, setAutoScanning] = useState(false);

  const loadMore = useCallback(
    async (count: number = HISTORY_BATCH_SIZE, extend = true) => {
      if (loadingRef.current || !activeRef.current) return;
      loadingRef.current = true;
      setState((current) => ({
        ...current,
        error: undefined,
        loadingMore: !current.loading,
      }));

      // Work on a copy and put it in the cache after every page, so that a
      // closed menu keeps what was scanned so far.
      const entry: LiveScanCacheEntry = entryRef.current ??
        liveScanCache.get(key) ?? {
          mentions: [],
          scanned: 0,
          tailToken: undefined,
          topEventId: undefined,
          healToken: undefined,
          pendingTopEventId: undefined,
          decryptionFailures: 0,
          oldestScannedTs: undefined,
          gone: new Set(),
        };
      const persist = () => {
        entryRef.current = { ...entry };
        keepScan(key, entryRef.current);
      };

      /** `deeper` when the page is older than everything looked at before. */
      const scanPage = async (
        from: string | undefined,
        until: string | undefined,
        limit: number,
        deeper = false
      ) => {
        const page = await command('room.mentions', {
          roomId,
          names: includeNames,
          from,
          until,
          limit: Math.min(limit, PAGE_LIMIT),
        });
        if (!activeRef.current) throw new Error('Mention scan cancelled');
        if (page.mentions.length > 0 || page.gone.length > 0) {
          entry.mentions = mergeMentionPage(entry.mentions, entry.gone, page, deeper);
        }
        entry.scanned += page.scanned;
        entry.decryptionFailures += page.undecryptable;
        if (
          page.oldestTs !== undefined &&
          (entry.oldestScannedTs === undefined || page.oldestTs < entry.oldestScannedTs)
        ) {
          entry.oldestScannedTs = page.oldestTs;
        }
        return page;
      };

      try {
        // Budget counts events asked of the homeserver.
        let budget = count;

        if (entry.topEventId === undefined) {
          // First scan ever: the range is the newest page; the deep frontier
          // begins just below it.
          const page = await scanPage(undefined, undefined, budget);
          budget -= Math.max(page.scanned, 1);
          entry.topEventId = page.newest;
          entry.tailToken = page.end;
          persist();
        } else if (entry.healToken === undefined) {
          // What arrived since the last scan, down to its top: when it is
          // all in one page the range just moves its top up; otherwise a
          // gap is bridged below.
          const page = await scanPage(undefined, entry.topEventId, budget);
          budget -= Math.max(page.scanned, 1);
          if (page.reached || page.end === undefined) {
            if (page.scanned > 0 && page.newest) entry.topEventId = page.newest;
          } else {
            entry.healToken = page.end;
            entry.pendingTopEventId = page.newest;
          }
          persist();
        }

        // Heal: bridge any gap between the newest end and the old top BEFORE
        // going deeper, so a scan always makes the range continuous first.
        // Resumes across scans via `healToken`, bounded by the budget, so a
        // huge gap heals over several scans.
        while (activeRef.current && budget > 0 && entry.healToken) {
          // eslint-disable-next-line no-await-in-loop
          const page = await scanPage(entry.healToken, entry.topEventId, budget);
          budget -= Math.max(page.scanned, 1);
          if (page.reached || page.end === undefined) {
            entry.topEventId = entry.pendingTopEventId ?? entry.topEventId;
            entry.healToken = undefined;
            entry.pendingTopEventId = undefined;
          } else {
            entry.healToken = page.end;
          }
          persist();
        }

        // Extend deeper history from the tail frontier — only on an explicit
        // scan (`extend`) and only once the range is continuous (no pending
        // heal), so reopens stay fast and the scanned count does not creep up.
        while (activeRef.current && extend && budget > 0 && !entry.healToken && entry.tailToken) {
          // eslint-disable-next-line no-await-in-loop
          const page = await scanPage(entry.tailToken, undefined, budget, true);
          budget -= Math.max(page.scanned, 1);
          entry.tailToken = page.end;
          persist();
        }

        const hasMore = entry.healToken !== undefined || entry.tailToken !== undefined;
        hasMoreRef.current = hasMore;
        persist();
        if (!activeRef.current) return;
        setState((current) => ({
          ...current,
          loading: false,
          loadingMore: false,
          hasMore,
          mentions: entry.mentions,
          scannedMessageCount: entry.scanned,
          fallbackActive: encrypted,
          decryptionFailures: entry.decryptionFailures,
          oldestScannedTs: entry.oldestScannedTs,
        }));
      } catch (err) {
        if (!activeRef.current) return;
        setState((current) => ({
          ...current,
          loading: false,
          loadingMore: false,
          mentions: entry.mentions,
          scannedMessageCount: entry.scanned,
          error: err instanceof Error ? err.message : 'Failed to load mentions.',
        }));
      } finally {
        loadingRef.current = false;
      }
    },
    [command, encrypted, includeNames, key, roomId]
  );

  const stopAutoScan = useCallback(() => {
    autoScanRef.current = false;
    setAutoScanning(false);
  }, []);

  // Scan batch after batch until a new mention turns up, history is exhausted,
  // or the user stops it. Progress is tracked via the scanned count so the
  // loop bails out (instead of spinning) if a `loadMore` makes no headway —
  // e.g. it short-circuited because another scan was already running.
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
        const beforeMentions = entryRef.current?.mentions.length ?? 0;
        const beforeScanned = entryRef.current?.scanned ?? 0;
        const startedAt = Date.now();
        // eslint-disable-next-line no-await-in-loop
        await loadMore(batch);
        const elapsed = Date.now() - startedAt;
        if ((entryRef.current?.mentions.length ?? 0) > beforeMentions) break;
        if ((entryRef.current?.scanned ?? 0) === beforeScanned) break;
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
    // Start from what an earlier opening of the menu scanned. Extend deeper
    // history only on the first open of this room (no cache yet). Reopens
    // still scan what arrived since and heal any gap, but skip the deep
    // extend — so a normal reopen stays instant and the scanned count does
    // not creep up.
    const cached = liveScanCache.get(key);
    if (cached) keepScan(key, cached);
    entryRef.current = cached ? { ...cached } : undefined;
    hasMoreRef.current = true;
    autoScanRef.current = false;
    setAutoScanning(false);
    setState(
      cached
        ? {
            ...initialState(encrypted),
            mentions: cached.mentions,
            scannedMessageCount: cached.scanned,
            decryptionFailures: cached.decryptionFailures,
            oldestScannedTs: cached.oldestScannedTs,
          }
        : initialState(encrypted)
    );
    loadMore(HISTORY_BATCH_SIZE, !cached).catch(() => undefined);
  }, [encrypted, key, loadMore]);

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
