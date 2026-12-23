import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAccount, useCommand, useSignIn, useStreamValue } from '../../backend/hooks';
import { EventItem, FoundMention, SearchPage, SearchParams } from '../../backend/protocol.gen';
import {
  MentionScan,
  ScanStep,
  blockedStamp,
  blockedUnion,
  coverRange,
  emptyScan,
  forgetFound,
  mergeCovered,
  runScan,
  scanUntilFound,
  takePage,
  unblockedSince,
  withLoaded,
} from './mentionScan';
import {
  StaleSearchReply,
  stampHolds,
  stampKey,
  useSearchIndexState,
} from '../features/message-search/searchIndex';
import {
  IndexedMentionsState,
  emptyIndexedMentions,
  mentionSearches,
  nextIndexedMentionsInOrder,
  searchableName,
} from './indexedMentions';
import { matchesRecentMention } from '../notifications/mentions';
import { useIgnoredUsers } from './useIgnoredUsers';
import { useBlockedMentionsKnown } from './useBlockedMentions';
import { isSignInRetired, onSignInsChanged } from '../state/signIns';

const HISTORY_BATCH_SIZE = 100;
/** How long the mentions wait for the list of people blocked from mentioning. */
const BLOCKED_PATIENCE_MS = 2000;
const NOBODY: string[] = [];
// Adaptive auto-scan bounds: the batch grows through empty stretches but never
// exceeds SCAN_MAX_BATCH (large pages get slow/flaky server-side), and backs off
// — halving, floored at HISTORY_BATCH_SIZE — after any batch slower than SCAN_SLOW_MS.
const SCAN_MAX_BATCH = 1000;
const SCAN_SLOW_MS = 4000;
// The most of the loaded events looked through when the list opens.
const LOADED_LIMIT = 1000;
// The newest of them looked through once something was said in the room, and
// how long that waits for what is said right after.
const NEWEST_LIMIT = 50;
const SAID_SETTLE_MS = 400;

type RoomMentionsState = {
  /** Where the mentions are, newest first; each is read with `readMention`. */
  mentions: FoundMention[];
  /**
   * Whether they are those of the list before (the other choice of names),
   * shown until this one's own are there; they are not read again.
   */
  stale: boolean;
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

/** A mention that may not be shown for now: its room waits for a deletion, or the index. */
export class WithheldMention extends Error {}

/**
 * The scans of rooms, kept while the app runs so that opening the list again
 * goes on from where it stopped: where mentions are and how far the scan got,
 * never what a message says. Keyed by account, room and kind of scan.
 */
export const liveScanCache = new Map<string, MentionScan>();
/** How many rooms' scans are kept; the least recently used goes first. */
const LIVE_SCAN_ROOMS = 32;
export const liveCacheKey = (
  account: string,
  signIn: string | undefined,
  roomId: string,
  names: boolean
) => JSON.stringify([account, signIn ?? '', roomId, names]);
/**
 * Whether a scan kept from an earlier opening was made for the user's room
 * nickname `displayName` (`''`: none): one made for another is not shown
 * again. While the nickname is not known yet, nothing tells it apart.
 */
export const scanForName = (
  scan: MentionScan | undefined,
  includeNames: boolean,
  displayName: string | undefined
): MentionScan | undefined => {
  if (!scan || !includeNames || displayName === undefined || scan.forName === undefined) {
    return scan;
  }
  return scan.forName === displayName ? scan : undefined;
};

export const keepScan = (key: string, scan: MentionScan) => {
  // A scan that ends after its sign-in did keeps nothing.
  const [, signIn] = JSON.parse(key) as [string, string];
  if (isSignInRetired(signIn || undefined)) return;
  liveScanCache.delete(key);
  liveScanCache.set(key, scan);
  if (liveScanCache.size > LIVE_SCAN_ROOMS) {
    const oldest = liveScanCache.keys().next().value;
    if (oldest !== undefined) liveScanCache.delete(oldest);
  }
};

/**
 * Forgets the scans of a sign-in that ended, and those of its account no
 * sign-in names (all of the account's when `signIn` is not given).
 */
export const forgetMentionScans = (account: string, signIn?: string): void => {
  Array.from(liveScanCache.keys())
    .filter((key) => {
      const [owner, of] = JSON.parse(key) as [string, string];
      return owner === account && (signIn === undefined || of === '' || of === signIn);
    })
    .forEach((key) => liveScanCache.delete(key));
};

// What was found for a sign-in that ended goes in every view.
onSignInsChanged(({ ended }) =>
  ended.forEach(({ account, signIn }) => forgetMentionScans(account, signIn))
);

type RoomMentionsControls = {
  loadMore: (count?: number, extend?: boolean, newest?: boolean) => Promise<ScanStep>;
  /** True while "scan until a new mention is found" is running. */
  autoScanning: boolean;
  /** Looks through `most` messages at most, or without end. */
  startAutoScan: (most?: number) => Promise<void>;
  stopAutoScan: () => void;
  /**
   * One mention as it reads now, or null once it no longer mentions the
   * user; it then leaves the list. A new function when they are to be read
   * again: a row goes on showing what it has until the answer, and when that
   * is a failure, which says nothing of the message.
   */
  readMention: (eventId: string) => Promise<EventItem | null>;
  /** The mentions that came since the list was read, newest first, not in it yet. */
  arrived: FoundMention[];
  /** Puts them in. */
  takeArrived: () => void;
};

const initialState = (live: boolean): RoomMentionsState => ({
  mentions: [],
  stale: false,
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
 *
 * Each is read when it is shown, and read again when its message changes
 * while the list is open: deleted or edited (`eventChanges`), its sender
 * ignored, or text removed from the index. `said` changes with each message
 * in the room: this device is then asked for new mentions, which wait
 * (`arrived`) so that nothing moves under the reader.
 */
export function useRoomMentions(
  roomId: string,
  encrypted: boolean,
  includeNames: boolean,
  displayName?: string,
  said?: string
): RoomMentionsState & RoomMentionsControls {
  const account = useAccount();
  const signIn = useSignIn();
  const command = useCommand();
  const key = liveCacheKey(account, signIn, roomId, includeNames);
  const indexState = useSearchIndexState();
  const indexedRoom =
    encrypted && indexState?.enabled && indexState.unavailable === undefined
      ? indexState.rooms.find((room) => room.roomId === roomId && room.picked)
      : undefined;
  // Whether the room is read from the index is known once the index says,
  // and has opened: an index still opening is not a reason to scan.
  const indexKnown =
    !encrypted ||
    (indexState !== undefined &&
      indexState.unavailable !== 'opening' &&
      indexState.unavailable !== 'busy');
  const indexedRoomRef = useRef(indexedRoom);
  indexedRoomRef.current = indexedRoom;
  const indexStateRef = useRef(indexState);
  indexStateRef.current = indexState;
  // A page of the index's search, read again when it was read under what
  // the page's state has moved past (its reply came after a newer state).
  const searchStamped = useCallback(
    async (params: SearchParams): Promise<SearchPage> => {
      for (let tries = 0; tries < 3; tries += 1) {
        // eslint-disable-next-line no-await-in-loop
        const page = await command('search.messages', params);
        if (stampHolds(page.stamp, indexStateRef.current)) return page;
      }
      throw new StaleSearchReply();
    },
    [command]
  );
  // Decided at the first page of a session of the list, and kept for it.
  const useIndexRef = useRef<boolean | undefined>(undefined);
  const indexSearchRef = useRef<IndexedMentionsState>(emptyIndexedMentions());
  const indexNamesRef = useRef<string[] | undefined>(undefined);

  // The backend stops this list's look at the history when it closes.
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
  // The user's room nickname (`''` for none; undefined until known): what
  // was scanned for another is not taken up again, and a new one while the
  // list is open starts the scan over. The nickname arriving after the list
  // opened is the one being scanned for.
  const nameRef = useRef(displayName);
  nameRef.current = displayName;
  const forNameRef = useRef<string>(undefined);
  const [nameChanges, setNameChanges] = useState(0);
  // The people blocked from mentioning the user: what a range was looked
  // through under is stamped on its scan (`MentionScan.blocked`). The list
  // starts once the list is known, or after a moment without it (then
  // nothing is stamped until it comes).
  const blockedKnown = useBlockedMentionsKnown();
  const blockedMentions = blockedKnown ?? NOBODY;
  const [blockedLate, setBlockedLate] = useState(false);
  const blockedWaiting = blockedKnown === undefined;
  useEffect(() => {
    if (!blockedWaiting) return undefined;
    const timer = setTimeout(() => setBlockedLate(true), BLOCKED_PATIENCE_MS);
    return () => clearTimeout(timer);
  }, [blockedWaiting]);
  const blockedReady = !blockedWaiting || blockedLate;
  const blockedKey = blockedKnown === undefined ? undefined : blockedStamp(blockedKnown);
  const blockedKeyRef = useRef(blockedKey);
  blockedKeyRef.current = blockedKey;
  const blockedSet = useMemo(() => new Set(blockedMentions), [blockedMentions]);
  const blockedSetRef = useRef<ReadonlySet<string>>(blockedSet);
  blockedSetRef.current = blockedSet;
  useEffect(() => {
    if (!includeNames || displayName === undefined) return;
    if (forNameRef.current === undefined) forNameRef.current = displayName;
    else if (forNameRef.current !== displayName) setNameChanges((n) => n + 1);
  }, [includeNames, displayName]);
  const kept = useCallback(
    () => scanForName(liveScanCache.get(key), includeNames, nameRef.current),
    [key, includeNames]
  );
  const keep = useCallback(
    (scan: MentionScan) => {
      // eslint-disable-next-line no-param-reassign
      scan.forName = includeNames ? forNameRef.current : undefined;
      // A range is stamped with everyone blocked while it was looked
      // through or kept, until it is looked through again whole.
      // eslint-disable-next-line no-param-reassign
      scan.blocked = blockedUnion(scan.blocked, blockedKeyRef.current);
      keepScan(key, scan);
    },
    [key, includeNames]
  );
  // The mentions among the events this device held when the list opened.
  const loadedRef = useRef<FoundMention[]>([]);
  // Each start of the list's scan (a room, a kind of scan, a new nickname)
  // is a session of its own: a page asked for in an earlier one is neither
  // shown nor kept when it arrives.
  const sessionRef = useRef(0);
  // The scan in flight and its session: a call while it runs waits for it.
  // `again`: a look through the covered range again, which a call to load
  // more waits for rather than takes as its own.
  const inFlightRef = useRef<{ session: number; step: Promise<ScanStep>; again?: boolean }>(
    undefined
  );
  // Set while "scan until a new mention is found" is running.
  const autoScanRef = useRef(false);
  // Set when the user stopped it: the batch under way ends with its page.
  const stoppedRef = useRef(false);
  const [autoScanning, setAutoScanning] = useState(false);

  // Rows read while the list is open, by event; dropped to be read again.
  const readsRef = useRef(new Map<string, Promise<EventItem | null>>());
  // Who sent each row read, once it answered.
  const sendersRef = useRef(new Map<string, string>());
  const [readVersion, setReadVersion] = useState(0);
  const [arrived, setArrived] = useState<FoundMention[]>([]);
  /** Reads these rows again; each shows what it has until then. */
  const readAgain = useCallback((eventIds: string[] | 'all') => {
    if (eventIds === 'all') readsRef.current.clear();
    else eventIds.forEach((eventId) => readsRef.current.delete(eventId));
    setReadVersion((version) => version + 1);
  }, []);

  const show = useCallback(
    (scan: MentionScan, extra: Partial<RoomMentionsState> = {}) => {
      if (!activeRef.current) return;
      const changed = scan.changedIds;
      if (changed && changed.length > 0) {
        // A page said these may read differently (deleted or edited): those
        // rows are read again, at once.
        // eslint-disable-next-line no-param-reassign
        scan.changedIds = undefined;
        readAgain(changed);
      }
      setState((current) => ({
        ...current,
        mentions: withLoaded(scan.found, loadedRef.current),
        stale: false,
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
    async (count: number, session: number): Promise<ScanStep> => {
      const current = () => sessionRef.current === session;
      const names = includeNames ? await command('room.mentionNames', { roomId }) : [];
      if (!current()) return noStep;
      if (!sameNames(indexNamesRef.current, names)) {
        // Renamed: what was found matched names that no longer count.
        indexNamesRef.current = names;
        indexSearchRef.current = emptyIndexedMentions();
        scanRef.current = emptyScan();
        readAgain('all');
      }
      const scan = scanRef.current ?? emptyScan();
      const before = new Set(scan.found.map((found) => found.eventId));
      // Advance past pages whose hits were all filtered out by blocked senders.
      const MAX_SKIP_PAGES = 5;
      let totalFound: Array<{ eventId: string; originServerTs: number }> = [];
      let hasMore = false;
      for (let page = 0; page < MAX_SKIP_PAGES; page += 1) {
        // eslint-disable-next-line no-await-in-loop
        const step = await nextIndexedMentionsInOrder(
          mentionSearches(roomId, names),
          indexSearchRef.current,
          searchStamped,
          account,
          (content) => matchesRecentMention(content, account, names),
          Math.min(count, 100),
          blockedSetRef.current
        );
        if (!current()) return noStep;
        totalFound = totalFound.concat(step.found);
        hasMore = step.hasMore;
        if (totalFound.length > 0 || !hasMore) break;
      }
      takePage(scan, {
        found: totalFound.map((mention) => ({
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
      show(scan, {
        loading: false,
        loadingMore: false,
        hasMore,
        indexedResults: true,
        incomplete: indexedRoomRef.current?.history !== 'complete',
        fallbackActive: false,
      });
      return {
        moved: totalFound.length > 0,
        found: scan.found.some((mention) => !before.has(mention.eventId)),
        hasMore,
      };
    },
    [account, command, includeNames, readAgain, roomId, searchStamped, show]
  );

  /** A scan of the room's history from the homeserver. */
  const livePage = useCallback(
    async (count: number, extend: boolean, newest: boolean, session: number): Promise<ScanStep> => {
      const ours = () => activeRef.current && sessionRef.current === session;
      // Work on a copy and put it in the cache after every page, so that a
      // closed list keeps what was scanned so far.
      const scan: MentionScan = { ...(scanRef.current ?? kept() ?? emptyScan()) };
      const before = new Set(scan.found.map((found) => found.eventId));
      const persist = (current: MentionScan) => {
        scanRef.current = { ...current };
        keep(scanRef.current);
      };
      const { hasMore, moved } = await runScan(
        scan,
        (page) =>
          command('room.mentions', { roomId, names: includeNames, scan: scanName, ...page }),
        {
          budget: count,
          extend,
          newest,
          active: () => ours() && !stoppedRef.current,
          progress: (progressed) => {
            if (!ours()) return;
            persist(progressed);
            show(progressed);
          },
        }
      );
      // Asked for under a nickname since changed: what it found is not this session's.
      if (!ours()) return noStep;
      persist(scan);
      show(scan, { loading: false, loadingMore: false, hasMore });
      return {
        moved,
        found: scan.found.some((mention) => !before.has(mention.eventId)),
        hasMore,
      };
    },
    [command, includeNames, keep, kept, roomId, scanName, show]
  );

  const loadMore = useCallback(
    (count: number = HISTORY_BATCH_SIZE, extend = true, newest = true): Promise<ScanStep> => {
      // One scan at a time: a call while one of this session runs gets that
      // one's result; one of an earlier session is waited for, then the
      // scan starts on its own.
      const session = sessionRef.current;
      const earlier = inFlightRef.current;
      if (earlier?.session === session && !earlier.again) return earlier.step;
      if (!activeRef.current) return Promise.resolve(noStep);
      setState((current) => ({ ...current, error: undefined, loadingMore: !current.loading }));
      const run = (earlier?.step ?? Promise.resolve(noStep))
        .then(() => {
          if (sessionRef.current !== session) return noStep;
          stoppedRef.current = false;
          useIndexRef.current ??= indexedRoomRef.current !== undefined;
          return useIndexRef.current
            ? indexPage(count, session)
            : livePage(count, extend, newest, session);
        })
        .catch((err): ScanStep => {
          if (sessionRef.current !== session) return noStep;
          const scan = scanRef.current ?? emptyScan();
          show(scan, {
            loading: false,
            loadingMore: false,
            indexedResults: useIndexRef.current === true,
            error: err instanceof Error ? err.message : 'Failed to load mentions.',
          });
          return { ...noStep, hasMore: state.hasMore };
        });
      const inFlight = { session, step: run };
      run.finally(() => {
        if (inFlightRef.current === inFlight) inFlightRef.current = undefined;
      });
      inFlightRef.current = inFlight;
      return run;
    },
    [indexPage, livePage, show, state.hasMore]
  );

  const readMention = useCallback(
    (eventId: string) => {
      const known = readsRef.current.get(eventId);
      if (known) return known;
      const read = command('room.mention', { roomId, eventId, names: includeNames }).then(
        ({ item, stamp, withheld }) => {
          if (withheld || !stampHolds(stamp, indexStateRef.current)) {
            // Not to be read now (the room waits for the index to apply a
            // deletion), or read under what has changed since: kept in the
            // list, and read again when the index's state changes.
            throw new WithheldMention();
          }
          if (item) {
            sendersRef.current.set(eventId, item.sender);
            return item;
          }
          // No mention any more: it leaves the list, and what is kept.
          loadedRef.current = loadedRef.current.filter((found) => found.eventId !== eventId);
          setArrived((waiting) =>
            waiting.some((found) => found.eventId === eventId)
              ? waiting.filter((found) => found.eventId !== eventId)
              : waiting
          );
          const scan = scanRef.current;
          if (scan) {
            forgetFound(scan, eventId);
            if (!useIndexRef.current) keep(scan);
          }
          show(scan ?? emptyScan());
          return null;
        }
      );
      readsRef.current.set(eventId, read);
      read.catch(() => {
        if (readsRef.current.get(eventId) === read) readsRef.current.delete(eventId);
      });
      return read;
    },
    // `readVersion` gives the rows a new function to read with when they
    // are to read again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [command, roomId, includeNames, keep, show, readVersion]
  );

  const takeArrived = useCallback(() => {
    loadedRef.current = [...arrived, ...loadedRef.current];
    setArrived([]);
    show(scanRef.current ?? emptyScan());
  }, [arrived, show]);

  // Something was said in the room: what it says of the user waits above the
  // list. An empty list takes it in at once.
  const lookForArrivedRef = useRef<() => Promise<void>>(undefined);
  lookForArrivedRef.current = async () => {
    const session = sessionRef.current;
    const { found } = await command('room.mentionsLoaded', {
      roomId,
      names: includeNames,
      limit: NEWEST_LIMIT,
    });
    if (!activeRef.current || sessionRef.current !== session) return;
    const listed = withLoaded(scanRef.current?.found ?? [], loadedRef.current);
    const known = new Set(listed.map((mention) => mention.eventId));
    const fresh = found.filter((mention) => !known.has(mention.eventId));
    if (listed.length === 0) {
      if (fresh.length === 0) return;
      loadedRef.current = fresh;
      show(scanRef.current ?? emptyScan());
      return;
    }
    // One further down that the list has not come to yet is no news.
    const news = fresh.filter((mention) => mention.ts >= listed[0].ts);
    setArrived((waiting) => {
      const had = new Set(waiting.map((mention) => mention.eventId));
      const added = news.filter((mention) => !had.has(mention.eventId));
      return added.length > 0 ? withLoaded(waiting, added) : waiting;
    });
  };
  const saidRef = useRef(said);
  const lookTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    if (saidRef.current === said) return;
    saidRef.current = said;
    // In a room where people talk without a pause it does not wait for one.
    if (lookTimerRef.current !== undefined) return;
    lookTimerRef.current = setTimeout(() => {
      lookTimerRef.current = undefined;
      lookForArrivedRef.current?.().catch(() => undefined);
    }, SAID_SETTLE_MS);
  }, [said]);
  useEffect(
    () => () => {
      clearTimeout(lookTimerRef.current);
      lookTimerRef.current = undefined;
    },
    []
  );
  // Each is read as it comes, and again when it changed: one that is gone
  // before it was asked for is not counted, and the others show at once.
  useEffect(() => {
    arrived.forEach((mention) => readMention(mention.eventId).catch(() => undefined));
  }, [arrived, readMention]);

  // A message found that was deleted or edited since the list opened is
  // read again, wherever it is in the history; all are when some changes
  // were missed.
  const eventChanges = useStreamValue('eventChanges', { roomId }, account);
  const changesSeenRef = useRef<{ seq: number; missed: number } | undefined>(undefined);
  useEffect(() => {
    if (!eventChanges) return;
    const seen = changesSeenRef.current;
    changesSeenRef.current = { seq: eventChanges.seq, missed: eventChanges.missed };
    if (!seen) return;
    const oldestKept = eventChanges.recent[0]?.seq;
    if (
      eventChanges.seq < seen.seq ||
      eventChanges.missed !== seen.missed ||
      (oldestKept !== undefined && oldestKept > seen.seq + 1)
    ) {
      readAgain('all');
      return;
    }
    const changed = eventChanges.recent
      .filter((change) => change.seq > seen.seq)
      .map((change) => change.eventId);
    if (changed.length > 0) readAgain(changed);
  }, [eventChanges, readAgain]);

  // Someone ignored or no longer ignored: every row is read again.
  const ignored = useIgnoredUsers();
  const ignoredKey = ignored.join('\n');
  const ignoredSeenRef = useRef(ignoredKey);
  useEffect(() => {
    if (ignoredSeenRef.current === ignoredKey) return;
    ignoredSeenRef.current = ignoredKey;
    readAgain('all');
  }, [ignoredKey, readAgain]);

  // What may be shown changed (a deletion, a room left or withheld, the
  // index's session), or it is no longer known: every row is read again,
  // under the new stamp (`stampKey`). So are they when a withheld room is
  // released, which shows its rows again.
  // A scan the backend refused while the room was withheld goes on then
  // too: a withheld room's scan says nothing, not even where its mentions
  // are.
  const stamp = `${stampKey(indexState)}/${indexState?.withheld}`;
  const stampSeenRef = useRef(stamp);
  const stateKnownRef = useRef(indexState !== undefined);
  const failedRef = useRef(false);
  failedRef.current = state.error !== undefined;
  useEffect(() => {
    if (stampSeenRef.current === stamp) return;
    stampSeenRef.current = stamp;
    readAgain('all');
    // The first word of the index says nothing of a scan that failed before it.
    const known = stateKnownRef.current;
    stateKnownRef.current = indexStateRef.current !== undefined;
    if (known && failedRef.current && useIndexRef.current === false) {
      loadMore(HISTORY_BATCH_SIZE, false);
    }
  }, [stamp, readAgain, loadMore]);

  /**
   * Looks through the range already covered again, after someone was
   * unblocked: what they mentioned there was skipped. What it finds is added
   * in place, by event; nothing shown goes, and a failure leaves the list as
   * it was (to be looked through again the next time the list opens).
   */
  const coverAgain = useCallback(
    async (session: number): Promise<ScanStep> => {
      const current = () => activeRef.current && sessionRef.current === session;
      const listStamp = blockedKeyRef.current;
      if (useIndexRef.current) {
        const scan = scanRef.current;
        const names = indexNamesRef.current;
        if (!scan || names === undefined) return noStep;
        // Read to its end before: everything found again is shown.
        const before = indexSearchRef.current;
        const exhausted =
          before.cursors.length > 0 &&
          before.cursors.every((cursor) => cursor === null) &&
          before.held.length === 0;
        const oldest = exhausted ? undefined : scan.found[scan.found.length - 1]?.ts;
        const again = emptyIndexedMentions();
        const found: FoundMention[] = [];
        // Page by page until past the oldest shown, or the end.
        for (let page = 0; page < 50; page += 1) {
          // eslint-disable-next-line no-await-in-loop
          const step = await nextIndexedMentionsInOrder(
            mentionSearches(roomId, names),
            again,
            searchStamped,
            account,
            (content) => matchesRecentMention(content, account, names),
            100,
            blockedSetRef.current
          );
          if (!current()) return noStep;
          step.found.forEach((mention) =>
            found.push({ eventId: mention.eventId, ts: mention.originServerTs })
          );
          const passed =
            !exhausted &&
            (oldest === undefined ||
              again.cursors.every(
                (cursor, i) => cursor === null || (again.reached[i] ?? Infinity) < oldest
              ));
          if (!step.hasMore || passed) break;
        }
        // What is older than the list waits, in order, for later pages; it
        // too was read while its sender was blocked, and is read anew.
        const shown = found.filter((mention) => oldest === undefined || mention.ts >= oldest);
        const later = found.filter((mention) => oldest !== undefined && mention.ts < oldest);
        later.forEach((mention) => readsRef.current.delete(mention.eventId));
        const byId = new Map(scan.found.map((mention) => [mention.eventId, mention]));
        shown.forEach((mention) => {
          if (byId.has(mention.eventId)) return;
          byId.set(mention.eventId, mention);
          // Read while they were blocked, as no mention: read again.
          readsRef.current.delete(mention.eventId);
        });
        scan.found = Array.from(byId.values()).sort((a, b) => b.ts - a.ts);
        again.held = [
          ...later.map((mention) => ({ eventId: mention.eventId, originServerTs: mention.ts })),
          ...again.held,
        ].sort((a, b) => b.originServerTs - a.originServerTs);
        indexSearchRef.current = again;
        if (listStamp !== undefined) scan.blocked = listStamp;
        const hasMore = again.cursors.some((cursor) => cursor !== null) || again.held.length > 0;
        show(scan, { hasMore });
        return { moved: true, found: shown.length > 0, hasMore };
      }
      const scan = scanRef.current;
      if (!scan || scan.names === undefined) return noStep;
      const name = `${scanName}-again`;
      try {
        const { again, covered } = await coverRange(
          scan,
          (page) => command('room.mentions', { roomId, names: includeNames, scan: name, ...page }),
          { blocked: listStamp, budget: SCAN_MAX_BATCH, rounds: 20, active: current }
        );
        if (!current()) return noStep;
        const names = again.names ?? [];
        if (!sameNames(scan.names, names)) return noStep;
        const next: MentionScan = { ...scan };
        const before = next.found.length;
        // What was in the list; what joins it was read while its sender was
        // blocked, as no mention, and is read again.
        const had = new Set(
          withLoaded(next.found, loadedRef.current).map((mention) => mention.eventId)
        );
        const joined = (eventId: string) => {
          if (had.has(eventId)) return;
          had.add(eventId);
          readsRef.current.delete(eventId);
        };
        mergeCovered(next, again.found);
        // What the second look found changed since is read again too, those
        // rows alone (`show`).
        if (again.changedIds?.length) {
          next.changedIds = [...(next.changedIds ?? []), ...again.changedIds];
        }
        next.found.forEach((mention) => joined(mention.eventId));
        if (covered && listStamp !== undefined) next.blocked = listStamp;
        scanRef.current = next;
        keep(next);
        // So are the mentions among the events this device holds.
        const loaded = await command('room.mentionsLoaded', {
          roomId,
          names: includeNames,
          limit: LOADED_LIMIT,
        }).catch(() => undefined);
        if (!current()) return noStep;
        if (loaded) {
          const byId = new Map(loadedRef.current.map((mention) => [mention.eventId, mention]));
          loaded.found.forEach((mention) => {
            if (byId.has(mention.eventId)) return;
            byId.set(mention.eventId, mention);
            joined(mention.eventId);
          });
          loadedRef.current = Array.from(byId.values());
        }
        show(next);
        return { moved: true, found: next.found.length > before, hasMore: true };
      } finally {
        command('room.stopMentions', { scan: name }).catch(() => undefined);
      }
    },
    [account, command, includeNames, keep, roomId, scanName, searchStamped, show]
  );

  /** `coverAgain`, after what is under way; it fails without a trace. */
  const lookAgain = useCallback((): Promise<ScanStep> => {
    const session = sessionRef.current;
    const earlier = inFlightRef.current;
    const run = (earlier?.step ?? Promise.resolve(noStep))
      .then(() => (sessionRef.current === session ? coverAgain(session) : noStep))
      .catch((): ScanStep => noStep);
    const inFlight = { session, step: run, again: true };
    run.finally(() => {
      if (inFlightRef.current === inFlight) inFlightRef.current = undefined;
    });
    inFlightRef.current = inFlight;
    return run;
  }, [coverAgain]);

  // Someone blocked or unblocked, here or on another device, while the list
  // is open: what is shown stays. The rows of those now blocked are read
  // again and leave the list (as are those not read yet); someone unblocked
  // has the range looked through again for what they mentioned.
  const blockedSeenRef = useRef(blockedKnown === undefined ? undefined : blockedSet);
  useEffect(() => {
    const before = blockedSeenRef.current;
    if (blockedKnown === undefined || before === blockedSet) return;
    blockedSeenRef.current = blockedSet;
    if (before === undefined) {
      // Who is blocked came after the scan started: what was looked through
      // meanwhile was looked through under it, and a range kept from an
      // earlier opening is looked through again if someone was unblocked since.
      const scan = scanRef.current;
      const listNow = blockedStamp(blockedKnown);
      if (scan && scan.blocked === undefined) {
        scan.blocked = listNow;
        if (!useIndexRef.current) keep(scan);
      } else if (scan && unblockedSince(scan.blocked, listNow)) {
        lookAgain().catch(() => undefined);
      }
      return;
    }
    const blocked = [...blockedSet].filter((user) => !before.has(user));
    if (blocked.length > 0) {
      const now = new Set(blocked);
      const ids = Array.from(readsRef.current.keys()).filter((eventId) => {
        const sender = sendersRef.current.get(eventId);
        return sender === undefined || now.has(sender);
      });
      if (ids.length > 0) readAgain(ids);
      // The range kept now lacks what they mention: stamped so.
      const scan = scanRef.current;
      if (scan && useIndexRef.current === false) keep(scan);
    }
    if ([...before].some((user) => !blockedSet.has(user))) {
      lookAgain().catch(() => undefined);
    }
  }, [blockedKnown, blockedSet, keep, readAgain, lookAgain]);

  const stopAutoScan = useCallback(() => {
    stoppedRef.current = autoScanRef.current;
    autoScanRef.current = false;
    setAutoScanning(false);
  }, []);

  // Scan batch after batch until a new mention turns up, history is exhausted,
  // a batch gets nowhere, `most` were looked at, or the user stops it. Turned
  // on while a scan runs, it starts with the result of that scan.
  const startAutoScan = useCallback(
    async (most?: number) => {
      if (autoScanRef.current) return;
      stoppedRef.current = false;
      autoScanRef.current = true;
      setAutoScanning(true);
      try {
        await scanUntilFound(
          // What arrives meanwhile is told by the room itself (`said`).
          (batch, first) => loadMore(batch, true, first),
          () => autoScanRef.current && activeRef.current,
          { smallest: HISTORY_BATCH_SIZE, largest: SCAN_MAX_BATCH, slowMs: SCAN_SLOW_MS, most }
        );
      } finally {
        autoScanRef.current = false;
        if (activeRef.current) setAutoScanning(false);
      }
    },
    [loadMore]
  );

  // Halt any in-flight auto-scan when the list unmounts.
  useEffect(
    () => () => {
      autoScanRef.current = false;
    },
    []
  );

  // The list that was read, by what it was read for.
  const settledRef = useRef<string>(undefined);
  useEffect(() => {
    // Go on from what an earlier opening of the list scanned: where its
    // mentions are, each read anew. Extend deeper history only on the first
    // open of this room (no cache yet). Reopens still scan what arrived
    // since and heal any gap, but skip the deep extend — so a normal reopen
    // stays quick and the scanned count does not creep up.
    if (!indexKnown || !blockedReady) return undefined;
    // An index that was away for a moment (another tab took it over) changes
    // nothing of a list already read: it stays, with all its pages.
    const session = JSON.stringify([key, encrypted, nameChanges]);
    if (settledRef.current === session) return undefined;
    settledRef.current = undefined;
    sessionRef.current += 1;
    // A name the index cannot look up is scanned for, as v1.9.3 did.
    useIndexRef.current = undefined;
    indexSearchRef.current = emptyIndexedMentions();
    indexNamesRef.current = undefined;
    const cached = indexedRoomRef.current ? undefined : kept();
    if (cached) keepScan(key, cached);
    forNameRef.current = includeNames ? nameRef.current ?? cached?.forName : undefined;
    scanRef.current = cached ? { ...cached } : undefined;
    readsRef.current.clear();
    sendersRef.current.clear();
    loadedRef.current = [];
    setArrived([]);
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
      setState((before) => ({
        ...initialState(encrypted && live),
        ...(cached
          ? {
              mentions: cached.found,
              scannedMessageCount: cached.scanned,
              decryptionFailures: cached.decryptionFailures,
              oldestScannedTs: cached.oldestScannedTs,
            }
          : { mentions: before.mentions, stale: before.mentions.length > 0 }),
      }));
      if (live) {
        // What the events this device holds say, at once and also offline;
        // then the homeserver is asked.
        const loaded = await command('room.mentionsLoaded', {
          roomId,
          names: includeNames,
          limit: LOADED_LIMIT,
        }).catch(() => undefined);
        if (cancelled) return;
        if (loaded && loaded.found.length > 0) {
          loadedRef.current = loaded.found;
          show(scanRef.current ?? emptyScan(), { loading: false });
        }
      }
      await loadMore(HISTORY_BATCH_SIZE, !cached);
      if (!cancelled) settledRef.current = session;
      // Kept from an opening while someone since unblocked was blocked: the
      // range it covered is looked through again for what they mentioned.
      const listNow = blockedKeyRef.current;
      if (
        !cancelled &&
        cached &&
        listNow !== undefined &&
        unblockedSince(cached.blocked, listNow)
      ) {
        await lookAgain();
      }
    };
    start().catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // `loadMore` changes with the state it reads; the session starts once
    // per room, kind of scan and index decision.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [encrypted, key, indexKnown, blockedReady, nameChanges]);

  // Followed while the list is open: once the index has all of the room's
  // history, the list is read again for what came in below it.
  const incomplete = indexedRoom ? indexedRoom.history !== 'complete' : state.incomplete;
  const wasIncompleteRef = useRef(incomplete);
  useEffect(() => {
    const was = wasIncompleteRef.current;
    wasIncompleteRef.current = incomplete;
    if (was && !incomplete && indexedRoom && useIndexRef.current && settledRef.current) {
      lookAgain().catch(() => undefined);
    }
  }, [incomplete, indexedRoom, lookAgain]);

  return useMemo(
    () => ({
      ...state,
      incomplete,
      loadMore,
      autoScanning,
      startAutoScan,
      stopAutoScan,
      readMention,
      arrived,
      takeArrived,
    }),
    [
      state,
      incomplete,
      loadMore,
      autoScanning,
      startAutoScan,
      stopAutoScan,
      readMention,
      arrived,
      takeArrived,
    ]
  );
}
