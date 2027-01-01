import React, {
  RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useAtomValue } from 'jotai';
import { hashKey, useInfiniteQuery } from '@tanstack/react-query';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Badge, Box, Button, Icon, IconButton, Icons, Spinner, Text, config } from 'folds';
import { useAccount, useReplica, useSignIn, useStreamItem } from '../../../../backend/hooks';
import { useEncryptedRooms, useRooms } from '../../../hooks/useRooms';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { useSetting } from '../../../state/preferences';
import { mDirectAtom } from '../../../state/mDirectList';
import { decodeSearchParamValueArray } from '../../../pages/pathUtils';
import { Announced } from '../../../components/Announced';
import { DrawerOrModal } from '../../../components/drawer/DrawerOrModal';
import { useOpenSettings } from '../../preferences/useSettingsPlace';
import { PageHero, PageHeroEmpty, PageHeroSection } from '../../../components/page';
import type { FoundMessage } from '../../message-search/searchResults';
import {
  MessageSearchParams,
  SearchOrderBy,
  SearchOrderOldest,
  historyFilling,
  indexFilter,
  resultCountText,
  useMessageSearch,
} from '../../message-search/useMessageSearch';
import {
  HOMESERVER_NEEDS_WORDS,
  HOMESERVER_NO_OLDEST,
  HOMESERVER_NO_STICKERS,
  HOMESERVER_UNSEARCHED_KINDS,
  anyFilter,
  filterCount,
  readFilters,
} from '../../message-search/filterValues';
import { OrderButton, SearchHostProvider, useHostingSearch } from '../../message-search/filters';
import {
  stampKey,
  useEncryptedSearchAvailability,
  useSearchIndexState,
} from '../../message-search/searchIndex';
import { SearchResultGroup } from '../../message-search/SearchResultGroup';
import type { OpenMessage } from '../../message-search/resultTarget';
import { searchKey } from '../../message-search/searchKeys';
import {
  CURSOR_PAGES,
  CURSOR_PARAM,
  PlaceAnchor,
  SEARCH_KEEP_MS,
  keepPlace,
  newSearchStart,
  placeKey,
  placeOf,
  takeSearchStart,
  topRow,
  writeCursor,
} from '../../message-search/searchPlace';
import type { IndexState } from '../../../../backend/protocol.gen';
import { useIgnoredUsersKnown } from '../../../hooks/useIgnoredUsers';
import { scrollWithRows } from '../../../utils/dom';
import { INTO_THREAD, threadShown } from '../intoThread';
import { mergeNewest, mergeTurns, runsOf, searchDecided } from './mergeSearch';
import { ResultStore, StoreOrder, lastShownStore, showStore, storeFor } from './resultStore';
import { useStoreRemovals } from './useStoreRemovals';
import { ColumnFilters } from './ColumnFilters';
import * as css from './MergedSearch.css';
import { FILTERS_PARAM, searchScopeId, sideSearchCarried } from './sideSearch';

/** How long scrolling rests before the cursor in the address follows it. */
const CURSOR_SETTLE_MS = 400;
/** How soon a search that found nothing while history comes in is asked again. */
const FILLING_RECHECK_MS = 3_000;
/** How long after a search was started a later answer may still come in at the top, in sight. */
const START_MS = 2_000;
/**
 * What a search that found nothing says: not final while Dirac still fetches
 * older messages of a room searched (`filling`). The status line above
 * already says "No results"; this says what was looked for.
 */
function noResultsText(filling: boolean, term?: string): React.ReactNode {
  const still = 'Dirac is still fetching older messages, and more results can appear.';
  if (filling) {
    return term ? (
      <>
        No results so far for <b>{`"${term}"`}</b>. {still}
      </>
    ) : (
      `No results so far for the selected filters. ${still}`
    );
  }
  return term ? (
    <>
      Nothing matched <b>{`"${term}"`}</b>
    </>
  ) : (
    'Nothing matched the selected filters.'
  );
}

/** The one next step a search that found nothing offers, if any. */
type EmptyStep = { label: string; onClick: () => void };

/** A search that found nothing: one centered, subdued note. */
function SearchEmpty({
  filling,
  term,
  step,
}: {
  filling: boolean;
  term?: string;
  step?: EmptyStep;
}) {
  return (
    <Box
      className={css.SearchEmpty}
      direction="Column"
      alignItems="Center"
      gap="200"
      data-testid="search-empty"
    >
      <Icon className={css.SearchEmptyIcon} size="200" src={Icons.MessageSearch} />
      <Text size="T300" priority="300" align="Center" data-testid="search-no-results">
        {noResultsText(filling, term)}
      </Text>
      {step && (
        <Button size="300" radii="300" variant="Secondary" fill="Soft" onClick={step.onClick}>
          <Text size="B300">{step.label}</Text>
        </Button>
      )}
    </Box>
  );
}

/** The row of a result in the list `scroll`, by its event ID. */
const rowOf = (scroll: HTMLElement, eventId: string): HTMLElement | null =>
  scroll.querySelector<HTMLElement>(
    `[data-testid="search-result"][data-event-id="${CSS.escape(eventId)}"]`
  );

/** The search index's state last seen, per login. */
const lastIndexStates = new Map<string, IndexState>();

/** What relevance does over both searches, as the sort menu says. */
export const RANK_NOTE =
  'Results alternate between encrypted and unencrypted rooms, starting with the best match from each group.';

/**
 * Puts the list `scroll` back on a place, before the first paint and again
 * each frame while the rows around it are laid out, until it holds still:
 * on the row `anchor` where it is drawn, else at `scrollTop`.
 */
const holdPlace = (
  list: HTMLElement,
  scrollTop: number | undefined,
  anchor: PlaceAnchor | undefined,
  done: () => void
): (() => void) => {
  const scroll = list;
  if (scrollTop !== undefined) scroll.scrollTop = scrollTop;
  const away = () => {
    const row = anchor ? rowOf(scroll, anchor.eventId) : null;
    if (!anchor || !row) return (scrollTop ?? scroll.scrollTop) - scroll.scrollTop;
    return row.getBoundingClientRect().top - scroll.getBoundingClientRect().top - anchor.offset;
  };
  let frame = 0;
  let still = 0;
  let tries = 0;
  const hold = () => {
    const off = away();
    if (Math.abs(off) > 1) {
      scrollWithRows(scroll, off);
      still = 0;
    } else {
      still += 1;
    }
    tries += 1;
    if (still >= 3 || tries > 60) {
      done();
      return;
    }
    frame = requestAnimationFrame(hold);
  };
  hold();
  return () => cancelAnimationFrame(frame);
};

type MergedSearchProps = {
  /** The joined rooms of the scope: the space's, Home's, or every room's. */
  rooms: string[];
  /**
   * Names the scope, for the list to be the same one while its rooms come
   * and go: the space, Home, or every room.
   */
  scope: string;
  /** What the scope is called among the filters: "Space" or "Home". */
  defaultRoomsFilterName: string;
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Beside a room: closes the column. */
  onClose?: () => void;
  /** Beside a room: the same search on the full page. */
  onFullPage?: () => void;
  /**
   * The full page: the filters show in full above the list, results open
   * their room without the search beside it, and with nothing asked yet it
   * invites a search.
   */
  asPage?: boolean;
};

/**
 * A search beside the room, as one list: the encrypted rooms through this
 * device's index, the others through the homeserver, merged newest first
 * (or oldest first, or each search's best in turn). Every filter of the
 * full-page search applies to the whole list: the homeserver takes the
 * words, the rooms and the people, and the rest is held to here, as each
 * of its results is checked.
 */
/** The filters a search has picked, its rooms and "Global" counted too. */
export const pickedFilters = (params: URLSearchParams): number =>
  filterCount(readFilters(params)) + (params.get('rooms') ? 1 : 0) + (params.get('global') ? 1 : 0);

/** Opens a search's filters, with the count of those picked. */
export function FiltersButton({ count, onClick }: { count: number; onClick: () => void }) {
  return (
    <Button
      size="300"
      radii="300"
      variant={count > 0 ? 'Primary' : 'Secondary'}
      fill="Soft"
      before={<Icon size="100" src={Icons.Filter} />}
      after={
        count > 0 ? (
          <Badge variant="Primary" fill="Solid" size="400" radii="Pill">
            <Text as="span" size="L400">
              {count}
            </Text>
          </Badge>
        ) : undefined
      }
      onClick={onClick}
    >
      <Text size="B300">Filters</Text>
    </Button>
  );
}

/**
 * The line under a search's title: "Searching…" until rows show, then their
 * count; a spinner after the count while more is fetched, in a slot of its
 * own so the count never moves.
 */
function SearchStatus({
  rows,
  more,
  finalEmpty,
  fetching,
}: {
  rows: number;
  more: boolean;
  finalEmpty: boolean;
  fetching: boolean;
}) {
  if (rows === 0 && !finalEmpty) {
    return (
      <Box alignItems="Center" gap="100">
        <span className={css.SearchStatusSlot}>
          <Spinner size="50" variant="Secondary" />
        </span>
        <Text size="T200" priority="300" data-testid="search-result-count">
          Searching…
        </Text>
      </Box>
    );
  }
  return (
    <Box alignItems="Center" gap="100">
      <Text size="T200" priority="300" data-testid="search-result-count">
        {rows === 0 ? 'No results' : resultCountText(rows, more)}
      </Text>
      <span className={css.SearchStatusSlot} aria-hidden={!fetching}>
        {fetching && rows > 0 && <Spinner size="50" variant="Secondary" />}
      </span>
    </Box>
  );
}

export function MergedSearch({
  rooms,
  scope,
  defaultRoomsFilterName,
  scrollRef,
  onClose,
  onFullPage,
  asPage = false,
}: MergedSearchProps) {
  const account = useAccount();
  const roomStore = useRooms();
  const mDirects = useAtomValue(mDirectAtom);
  const location = useLocation();
  const [params] = useSearchParams();
  const { navigateRoom } = useRoomNavigate();
  const [hour24Clock] = useSetting('clock24');
  const [dateFormatString] = useSetting('dateFormat');
  const openSettings = useOpenSettings();
  const [ignoredUsers, ignoredKnown] = useIgnoredUsersKnown();
  const ignoredSenders = useMemo(() => [...ignoredUsers].sort(), [ignoredUsers]);

  const navigate = useNavigate();
  const term = params.get('term') ?? undefined;
  const paramsKey = params.toString();
  const filters = useMemo(() => readFilters(new URLSearchParams(paramsKey)), [paramsKey]);
  const filtered = anyFilter(filters);
  const picked = params.get('rooms');
  // The rooms picked, among the scope's; else the whole scope.
  const searched = useMemo(() => {
    const chosen = picked
      ? decodeSearchParamValueArray(picked).filter((r) => rooms.includes(r))
      : [];
    return chosen.length > 0 ? chosen : rooms;
  }, [picked, rooms]);
  const asked = params.get('order');
  // As the full page: relevance ranks words; filters alone come newest first.
  let order: string = SearchOrderBy.Recent;
  if (asked === SearchOrderOldest) order = SearchOrderOldest;
  else if (asked === SearchOrderBy.Rank && term) order = SearchOrderBy.Rank;
  const [filtersOpen, setFiltersOpen] = useState(() => params.get(FILTERS_PARAM) === '1');

  const { encryptedSearchEnabled, unavailableReason } = useEncryptedSearchAvailability();
  // The index's state as last known for this login, while the stream warms
  // up again as a list mounts (Back to it): what it showed may show again at
  // once, and is read anew if the state moved meanwhile.
  const liveIndexState = useSearchIndexState();
  if (liveIndexState !== undefined) lastIndexStates.set(account, liveIndexState);
  const indexState = liveIndexState ?? lastIndexStates.get(account);
  const indexed = useMemo(
    () => new Set((indexState?.rooms ?? []).map((room) => room.roomId)),
    [indexState]
  );
  const nowEncrypted = useEncryptedRooms();
  const encryptedRooms = useMemo(
    () => searched.filter((roomId) => nowEncrypted.has(roomId)),
    [searched, nowEncrypted]
  );
  const otherRooms = useMemo(
    () => searched.filter((roomId) => !nowEncrypted.has(roomId)),
    [searched, nowEncrypted]
  );
  const indexUsable = encryptedSearchEnabled && !unavailableReason;
  const searchedEncrypted = useMemo(
    () => (indexUsable ? encryptedRooms.filter((roomId) => indexed.has(roomId)) : []),
    [encryptedRooms, indexed, indexUsable]
  );
  const notIndexed = encryptedRooms.length - searchedEncrypted.length;
  // What the homeserver cannot do leaves its rooms out, and the list says
  // so: a search without words, the oldest first, and only stickers or polls.
  const onlyUnsearchedKinds =
    !!filters.hasTypes &&
    filters.hasTypes.every((kind) => HOMESERVER_UNSEARCHED_KINDS.includes(kind));
  const someUnsearchedKinds =
    !!filters.hasTypes &&
    filters.hasTypes.some((kind) => HOMESERVER_UNSEARCHED_KINDS.includes(kind));
  const homeserverNote = (() => {
    if (otherRooms.length === 0) return undefined;
    if (!term && filtered) return HOMESERVER_NEEDS_WORDS;
    if (order === SearchOrderOldest) return HOMESERVER_NO_OLDEST;
    if (someUnsearchedKinds) return HOMESERVER_NO_STICKERS;
    return undefined;
  })();
  const publicRooms = !term || order === SearchOrderOldest || onlyUnsearchedKinds ? [] : otherRooms;

  const encryptedParams: MessageSearchParams = {
    kind: 'encrypted',
    term,
    order,
    rooms: searchedEncrypted,
    ignoredSenders,
    ...filters,
  };
  const publicParams: MessageSearchParams = {
    kind: 'unencrypted',
    term,
    order,
    rooms: publicRooms,
    ignoredSenders,
    ...filters,
  };
  const searchEncrypted = useMessageSearch(encryptedParams);
  // What the index was asked, for a result's debug copy.
  const debugFilter = indexFilter(encryptedParams);
  const searchPublic = useMessageSearch(publicParams);
  // As the full page: kept per login, and what the index found under the
  // stamp of its state; nothing runs before the login and the ignored users
  // are known, so an ignored sender's rows never show for a moment.
  const slot = useStreamItem('accounts', {}, undefined, account)?.slot;
  const ready = slot !== undefined && ignoredKnown;
  const stamp = stampKey(indexState);
  const searchStamp = stamp !== undefined ? `${stamp}:${indexState?.withheld ?? 0}` : undefined;
  const encryptedOn =
    ready && searchedEncrypted.length > 0 && (!!term || filtered) && searchStamp !== undefined;
  const publicOn = ready && publicRooms.length > 0 && !!term;
  const encryptedKey = searchKey(
    account,
    slot,
    searchStamp,
    'encrypted',
    'merged',
    term,
    order,
    searchedEncrypted,
    filters,
    ignoredSenders
  );
  const publicKey = searchKey(
    account,
    slot,
    '0',
    'unencrypted',
    'merged',
    term,
    order,
    publicRooms,
    filters,
    ignoredSenders
  );

  // The results shown are those of the query's store (`resultStore.ts`),
  // which only grows: the two searches below are only how rows reach it.
  // Their answers are merged in; nothing they do (a new page, a refresh, a
  // new index stamp, a failure, a request in flight) is ever drawn itself.
  // The store's query is the words, the scope, the filters, the order and
  // who is ignored; the rooms the index holds, its stamp and the pages read
  // so far are not part of it, nor is what the address says of the room
  // beside it (a thread opened there).
  const queryParams = useMemo(() => searchScopeId(paramsKey), [paramsKey]);
  let storeOrder: StoreOrder = 'newest';
  if (order === SearchOrderOldest) storeOrder = 'oldest';
  else if (order === SearchOrderBy.Rank) storeOrder = 'rank';
  const identity = [
    account,
    slot ?? '',
    scope,
    term ?? '',
    storeOrder,
    queryParams,
    ignoredSenders.join(' '),
  ].join('\n');
  const list = [account, slot ?? '', asPage ? 'page' : 'column'].join('\n');
  const current = useMemo(() => storeFor(identity, storeOrder), [identity, storeOrder]);
  useSyncExternalStore(current.subscribe, current.getVersion);
  // A new query's store shows once it has something to show (a row, or
  // every search's answer that there is none): until then the list of the
  // query before stays on screen, dimmed.
  const before = lastShownStore(list);
  const shown = current.answered || !before ? current : before;
  const shownVersion = useSyncExternalStore(shown.subscribe, shown.getVersion);
  const stale = shown !== current;
  // The query whose rows are on screen, as their groups are given it: kept
  // with its store, so that a new query's words do not draw them again.
  const queries = useRef(
    new WeakMap<ResultStore, { term?: string; debugFilter: typeof debugFilter }>()
  );
  [current, shown].forEach((store) => {
    if (!queries.current.has(store)) queries.current.set(store, { term, debugFilter });
  });
  const shownQuery = queries.current.get(shown) ?? { term, debugFilter };
  useLayoutEffect(() => showStore(list, shown), [list, shown]);

  // Where this list was left, when it is shown again with its store still
  // in memory (Back to a room whose address holds the search): as it was,
  // without a fetch. Decided once, as it mounts.
  const thisPlace = placeKey(account, slot, `merged:${location.pathname}`, params);
  // A search a person started (Enter, on whatever words) is read anew from its
  // top, once; the way back to its entry is none.
  const started = newSearchStart(location.state);
  const [restored] = useState(() => {
    if (started !== undefined) return undefined;
    const kept = placeOf(thisPlace);
    return kept && current.size > 0
      ? { ...kept, keys: [hashKey(encryptedKey), hashKey(publicKey)] }
      : undefined;
  });

  const encrypted = useInfiniteQuery({
    enabled: encryptedOn,
    queryKey: encryptedKey,
    gcTime: SEARCH_KEEP_MS,
    refetchOnMount: (query: { queryHash: string }) => !restored?.keys.includes(query.queryHash),
    queryFn: ({ pageParam, signal }) => searchEncrypted(pageParam, signal),
    initialPageParam: '',
    getNextPageParam: (lastPage) => lastPage.next,
  });
  const homeserver = useInfiniteQuery({
    enabled: publicOn,
    queryKey: publicKey,
    gcTime: SEARCH_KEEP_MS,
    refetchOnMount: (query: { queryHash: string }) => !restored?.keys.includes(query.queryHash),
    queryFn: ({ pageParam, signal }) => searchPublic(pageParam, signal),
    initialPageParam: '',
    getNextPageParam: (lastPage) => lastPage.next,
  });
  const sides = [encrypted, homeserver];
  const on = [encryptedOn, publicOn];
  // A side's latest answer, kept through a refresh that failed. From the
  // homeserver, nothing cached from before this list mounted (rows may have
  // been deleted meanwhile) until it is read again, unless the list is
  // shown again from memory.
  const encryptedData = encryptedOn ? encrypted.data : undefined;
  const publicData =
    publicOn && (homeserver.isFetchedAfterMount || !!restored?.keys.includes(hashKey(publicKey)))
      ? homeserver.data
      : undefined;
  const answers = [encryptedData, publicData];
  const encryptedFilling = !!encryptedData?.pages.some((page) => page.filling);

  // The homeserver's side, after a page that stopped short (filters it
  // cannot apply left out page after page): read further when asked.
  const lastPublic = publicData?.pages[publicData.pages.length - 1];
  const publicPaused = !!lastPublic?.bounded && !!homeserver.hasNextPage;
  // Every row either search answered goes into the store at once, where
  // its order puts it: the list never waits for the slower search. The
  // merge of the two answers says only which search to read further.
  const arrived = useMemo(
    () =>
      answers.flatMap((data, side) =>
        (data?.pages.flatMap((page) => page.rooms) ?? [])
          .flatMap((group) => group.messages.map((item) => ({ roomId: group.roomId, item, side })))
          // By relevance, a row's turn: its place among its own search's.
          .map((row, place) => ({ ...row, place }))
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [encryptedData, publicData]
  );
  const released = useMemo(
    () => {
      const mergeSides = sides.map((side, index) => {
        const data = answers[index];
        const reached = data?.pages.reduce<number | undefined>(
          (at, page) => (page.reached === undefined ? at : Math.min(at ?? Infinity, page.reached)),
          undefined
        );
        return {
          groups: data?.pages.flatMap((page) => page.rooms) ?? [],
          // A side not loaded yet holds the rows back until its first page;
          // by relevance, one stopped short does not.
          hasMore:
            on[index] &&
            (data === undefined ||
              (!!side.hasNextPage &&
                !(index === 1 && publicPaused && order === SearchOrderBy.Rank))),
          ...(reached !== undefined ? { reached } : {}),
        };
      });
      return order === SearchOrderBy.Rank
        ? mergeTurns(mergeSides)
        : mergeNewest(mergeSides, order === SearchOrderOldest);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      encryptedData,
      publicData,
      encrypted.hasNextPage,
      homeserver.hasNextPage,
      encryptedOn,
      publicOn,
      publicPaused,
      order,
    ]
  );
  // Whether it is known what can be searched: the login, the ignored users
  // and, for encrypted rooms, the index's state once it is open.
  const decided = searchDecided(ready, indexState, encryptedRooms.length, indexUsable);
  const failedSides = sides.map((side, index) => on[index] && side.isError);
  const loading = sides.some((side, index) => on[index] && side.isFetching);

  // Into the store, before the browser paints: the rows released, the words
  // to highlight, what each search said of itself, and up to which change
  // of its rooms the homeserver checked its rows.
  useLayoutEffect(() => {
    current.merge(
      arrived,
      answers.flatMap((data) => data?.pages.flatMap((page) => page.highlights) ?? [])
    );
    if (encryptedData) {
      current.answer(0, { more: !!encrypted.hasNextPage, filling: encryptedFilling });
    }
    if (publicData) current.answer(1, { more: !!homeserver.hasNextPage, filling: false });
    publicData?.pages.forEach((page) => current.checkedUpTo(page, page.seen));
    if (
      encryptedOn || publicOn
        ? on.every((isOn, index) => !isOn || answers[index] !== undefined || failedSides[index])
        : decided
    ) {
      current.settle();
    }
  });

  // Rows of messages deleted, and of rooms left, go; edits are read again.
  useStoreRemovals(account, current, roomStore, () => {
    if (publicOn) homeserver.refetch();
  });

  // Read while Dirac still fetched the history of a room searched: read
  // again once it is done. Read before it started (a room picked for the
  // index after the search): read again, so that the answer says it is not
  // final and fills in as the history comes.
  const filling = encryptedOn && historyFilling(indexState, searchedEncrypted);
  useEffect(() => {
    if (!encryptedOn || encrypted.isFetching || encrypted.status !== 'success') return;
    if (encryptedFilling !== filling) encrypted.refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [encryptedFilling, filling, encrypted.isFetching, encrypted.dataUpdatedAt]);
  // A search the index could not answer, as while it opened, is asked again
  // once the index is ready.
  const indexReady = indexState !== undefined && !indexState.unavailable;
  const wasIndexReady = useRef(indexReady);
  useEffect(() => {
    const was = wasIndexReady.current;
    wasIndexReady.current = indexReady;
    if (indexReady && !was && encryptedOn && encrypted.status === 'error') encrypted.refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [indexReady]);
  // While Dirac still fetches the history of an encrypted room and nothing
  // was found, the index is asked again now and then.
  const emptyWhileFilling = current.settled && current.size === 0 && current.filling;
  useEffect(() => {
    if (!emptyWhileFilling || !encryptedOn) return undefined;
    const timer = setTimeout(() => encrypted.refetch(), FILLING_RECHECK_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [emptyWhileFilling, encrypted.dataUpdatedAt]);

  // The next page of the side that holds the rows back, when the end of the
  // list is near (or the list is short).
  useEffect(() => {
    const scroller = scrollRef.current;
    if (released.next === undefined || !scroller) return undefined;
    const side = sides[released.next];
    const near = () => scroller.scrollTop + scroller.clientHeight > scroller.scrollHeight - 600;
    const load = () => {
      // The homeserver's side, stopped short, reads further only when asked.
      if (released.next === 1 && publicPaused) return;
      if (
        near() &&
        answers[released.next as number] !== undefined &&
        side.hasNextPage &&
        !side.isFetchingNextPage
      ) {
        side.fetchNextPage();
      }
    };
    load();
    scroller.addEventListener('scroll', load, { passive: true });
    return () => scroller.removeEventListener('scroll', load);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [released, scrollRef, shownVersion]);

  // Back to a list kept in memory: at its place before the first paint. The
  // column's scroll element is attached after this component's first layout
  // effects: a second render binds to it.
  const [bound, setBound] = useState(!restored);
  const holding = useRef(!!restored);
  /** The row the list keeps where it stands on the screen as rows come in. */
  const heldRow = useRef<PlaceAnchor | undefined>(undefined);
  /** The row under the pointer, when it is over the list. */
  const pointedRow = useRef<string | undefined>(undefined);
  const rowToHold = (scroll: HTMLElement): PlaceAnchor | undefined => {
    const pointed = pointedRow.current && rowOf(scroll, pointedRow.current);
    if (pointed) {
      return {
        eventId: pointedRow.current as string,
        offset: pointed.getBoundingClientRect().top - scroll.getBoundingClientRect().top,
      };
    }
    return topRow(scroll);
  };
  /** The list is back on its place: that is what rows that come in now leave where it stands. */
  const held = () => {
    holding.current = false;
    if (scrollRef.current) heldRow.current = rowToHold(scrollRef.current);
  };
  // Stops a place being put back, when the search is asked again meanwhile.
  const stopHold = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    if (!bound) {
      setBound(true);
      return undefined;
    }
    const scroll = scrollRef.current;
    if (!restored || !scroll) {
      holding.current = false;
      return undefined;
    }
    stopHold.current = holdPlace(scroll, restored.scrollTop, restored.anchor, held);
    return stopHold.current;
    // Once bound, as it mounts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bound]);

  // The cursor: the row the address names (`at`), when the list was not kept
  // in memory, as after a reload. Pages are read until the row is among
  // those shown, at most `CURSOR_PAGES` of each side, and the list is put
  // back on it.
  const cursor = useRef<string | undefined>(
    restored ? undefined : params.get(CURSOR_PARAM) ?? undefined
  );
  const loadedPages = answers.reduce((pages, data) => pages + (data?.pages.length ?? 0), 0);
  useEffect(() => {
    const eventId = cursor.current;
    const scroll = scrollRef.current;
    // Nothing is searched before the login and the index are known.
    if (!eventId || !scroll || loading || (!encryptedOn && !publicOn) || stale) return undefined;
    if (!current.rows.some((row) => row.item.event.event_id === eventId)) {
      const side = released.next === undefined ? undefined : sides[released.next];
      if (side && side.hasNextPage && loadedPages < CURSOR_PAGES * 2) side.fetchNextPage();
      // While the index still opens, the row may be one of those it will find.
      else if (decided && (!side || answers[released.next as number] !== undefined)) {
        cursor.current = undefined;
      }
      return undefined;
    }
    const row = rowOf(scroll, eventId);
    if (!row) return undefined;
    holding.current = true;
    stopHold.current = holdPlace(scroll, undefined, { eventId, offset: 0 }, () => {
      held();
      cursor.current = undefined;
    });
    return stopHold.current;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [released, shownVersion, loading, loadedPages, scrollRef, stale, decided]);

  // Started again on the same words: read anew, a search still loading going
  // on, from its top; a place still being restored is given up. The rows
  // stay: the answers are merged into them. A list that just mounted, and
  // other words, read by themselves.
  const startedPlace = useRef<string | undefined>(undefined);
  const lastPlace = useRef<string | undefined>(undefined);
  // The search started last: when, how old each side's answer was then, when
  // the first new answer came, and whether the list was touched since.
  const start = useRef<
    { at: number; answered: number[]; first?: number; touched: boolean } | undefined
  >(undefined);
  useLayoutEffect(() => {
    const same = lastPlace.current === thisPlace;
    lastPlace.current = thisPlace;
    if (started === undefined) {
      if (!same) {
        startedPlace.current = undefined;
        start.current = undefined;
      }
      return;
    }
    takeSearchStart(started);
    startedPlace.current = thisPlace;
    start.current = {
      at: Date.now(),
      answered: sides.map((side) => side.dataUpdatedAt),
      touched: false,
    };
    if (!same) return;
    cursor.current = undefined;
    stopHold.current?.();
    holding.current = false;
    const scroll = scrollRef.current;
    if (scroll) {
      scroll.scrollTop = 0;
      heldRow.current = rowToHold(scroll);
    }
    writeCursor(undefined);
    if (encryptedOn) encrypted.refetch({ cancelRefetch: false });
    if (publicOn) homeserver.refetch({ cancelRefetch: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [started, thisPlace]);

  // Where the list is: written into the address as the cursor once
  // scrolling has rested, and kept for the way back to it.
  const placeNow = useRef<{ scrollTop: number; anchor?: PlaceAnchor }>({
    scrollTop: restored?.scrollTop ?? 0,
    anchor: restored?.anchor,
  });
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = () => {
      if (cursor.current || holding.current) return;
      if (scroll.scrollTop < 8) {
        writeCursor(undefined);
        return;
      }
      const eventId = topRow(scroll)?.eventId;
      if (eventId) writeCursor(eventId);
    };
    const onScroll = () => {
      placeNow.current = { scrollTop: scroll.scrollTop, anchor: topRow(scroll) };
      if (!holding.current) heldRow.current = rowToHold(scroll);
      clearTimeout(timer);
      timer = setTimeout(settled, CURSOR_SETTLE_MS);
    };
    scroll.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      clearTimeout(timer);
      scroll.removeEventListener('scroll', onScroll);
    };
  }, [scrollRef, bound]);

  // Rows that come in above or below the row being looked at (the one under
  // the pointer, else the first one on screen) leave it where it stands on
  // the screen: the list is moved by as much as they pushed it, before the
  // browser paints. Nothing shown is taken out or put in another order.
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return undefined;
    const touch = () => {
      if (start.current) start.current.touched = true;
    };
    const touches = ['wheel', 'keydown', 'pointerdown', 'touchstart'] as const;
    const point = (event: PointerEvent) => {
      const row = (event.target as Element | null)?.closest?.('[data-testid="search-result"]');
      pointedRow.current = row?.getAttribute('data-event-id') ?? undefined;
      if (row) touch();
      if (!holding.current) heldRow.current = rowToHold(scroll);
    };
    const leave = () => {
      pointedRow.current = undefined;
      if (!holding.current) heldRow.current = rowToHold(scroll);
    };
    scroll.addEventListener('pointermove', point, { passive: true });
    scroll.addEventListener('pointerleave', leave);
    touches.forEach((kind) => scroll.addEventListener(kind, touch, { passive: true }));
    return () => {
      touches.forEach((kind) => scroll.removeEventListener(kind, touch));
      scroll.removeEventListener('pointermove', point);
      scroll.removeEventListener('pointerleave', leave);
    };
  }, [scrollRef, bound]);
  // The first answer to a search a person started shows from its top, what is
  // new in sight; so does a later one that comes soon, while nobody touched
  // the list. Any other moves no row on screen.
  // Told only in an effect: the search may have been started since the render,
  // and the answer to the one before is none to it.
  const newAnswers = () =>
    sides.flatMap((side, index) =>
      on[index] && side.dataUpdatedAt > (start.current?.answered[index] ?? 0)
        ? [side.dataUpdatedAt]
        : []
    );
  useLayoutEffect(() => {
    const came = newAnswers();
    if (start.current && start.current.first === undefined && came.length > 0) {
      start.current.first = Math.min(...came);
    }
  });
  const fromTop = (scroll: HTMLElement): boolean => {
    const search = start.current;
    if (!search || scroll.scrollTop > 8 || pointedRow.current) return false;
    return (
      newAnswers().every((at) => at === search.first) ||
      (!search.touched && Date.now() - search.at <= START_MS)
    );
  };
  const placedStore = useRef(shown);
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const anchor = fromTop(scroll) ? undefined : heldRow.current;
    if (placedStore.current === shown && anchor && !holding.current) {
      const row = rowOf(scroll, anchor.eventId);
      if (row) {
        const off =
          row.getBoundingClientRect().top - scroll.getBoundingClientRect().top - anchor.offset;
        if (Math.abs(off) > 1) scrollWithRows(scroll, off);
      }
    }
    if (!holding.current) {
      heldRow.current = rowToHold(scroll);
      placeNow.current = {
        scrollTop: scroll.scrollTop,
        anchor: scroll.scrollTop > 8 ? topRow(scroll) : undefined,
      };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, shownVersion, scrollRef]);

  // What keeps a list's place for the way back to it: where it was, and its
  // rooms' change streams, held so that what changes meanwhile is known.
  const replica = useReplica();
  const signIn = useSignIn();
  const keepShownPlace = (key: string, store: ResultStore) => {
    if (store.size === 0) return;
    const streams = store
      .roomIds()
      .map((roomId) => replica.store('eventChanges', { roomId }, account, signIn));
    streams.forEach((stream) => replica.retain(stream));
    keepPlace(key, {
      scrollTop: placeNow.current.scrollTop,
      anchor: placeNow.current.anchor,
      measurements: [],
      release: () => streams.forEach((stream) => replica.release(stream)),
    });
  };

  // Another query's list in place of this one (new words, filters, order,
  // or Back to a search before): this one's place is kept, and the other
  // shows at its own kept place, else from its top.
  const shownPlace = useRef(thisPlace);
  useLayoutEffect(() => {
    const previous = placedStore.current;
    placedStore.current = shown;
    if (previous === shown) {
      if (!stale) shownPlace.current = thisPlace;
      return;
    }
    keepShownPlace(shownPlace.current, previous);
    shownPlace.current = thisPlace;
    cursor.current = undefined;
    stopHold.current?.();
    const scroll = scrollRef.current;
    if (!scroll) return;
    const kept = startedPlace.current === thisPlace ? undefined : placeOf(thisPlace);
    if (kept) {
      holding.current = true;
      stopHold.current = holdPlace(scroll, kept.scrollTop, kept.anchor, held);
    } else {
      holding.current = false;
      scroll.scrollTop = 0;
      placeNow.current = { scrollTop: 0 };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, thisPlace]);
  const leaving = useRef({ shownPlace, shown, keepShownPlace });
  leaving.current = { shownPlace, shown, keepShownPlace };
  useLayoutEffect(
    () => () => {
      const left = leaving.current;
      left.keepShownPlace(left.shownPlace.current, left.shown);
    },
    []
  );

  // The list as runs of rows of one room, each run keeping its element.
  // Which run each row was drawn in: kept per store.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const runKeys = useMemo(() => new Map<string, string>(), [shown]);
  const shownRows = shown.rows;
  // A group whose rows did not change keeps its list of them, so that it is
  // not drawn again when rows come in elsewhere.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const runItems = useMemo(() => new Map<string, FoundMessage[]>(), [shown]);
  const runs = useMemo(
    () =>
      runsOf(shownRows, runKeys).map((run) => {
        const items = run.rows.map((r) => r.item);
        const had = runItems.get(run.key);
        const kept =
          had && had.length === items.length && had.every((item, i) => item === items[i])
            ? had
            : items;
        runItems.set(run.key, kept);
        return { ...run, items: kept };
      }),
    [shownRows, runKeys, runItems]
  );
  // A result opened: the room at it, and the list's place kept for the way
  // back. One function for every group, so that none is drawn again for it.
  const open = useRef<OpenMessage>(undefined);
  open.current = (roomId, eventId, knownRootId, asItSays) => {
    const threadRootId = knownRootId ?? (asItSays ? threadShown(location, eventId) : undefined);
    const scroll = scrollRef.current;
    if (scroll) {
      placeNow.current = {
        scrollTop: scroll.scrollTop,
        anchor: topRow(scroll, eventId),
      };
    }
    // Back, or a reload, comes to it.
    writeCursor(eventId);
    const options = asItSays && !threadRootId ? { state: INTO_THREAD } : undefined;
    if (asPage) navigateRoom(roomId, eventId, options, threadRootId);
    else {
      navigateRoom(roomId, eventId, options, threadRootId, {
        search: sideSearchCarried(location.search, eventId),
      });
    }
  };
  const onOpen = useCallback<OpenMessage>((...to) => open.current?.(...to), []);
  const host = useHostingSearch();
  const nothingSearched = !encryptedOn && !publicOn;
  const nothingAsked = !term && !filtered;
  const shownFilters = pickedFilters(params);
  // A change of the filters is a new search: it starts at its top.
  const changeSearch = (next: URLSearchParams) => {
    next.delete(CURSOR_PARAM);
    next.delete(FILTERS_PARAM);
    navigate({ pathname: location.pathname, search: `?${next.toString()}` }, { replace: true });
  };
  const allowOldest = encryptedRooms.length > 0;
  // Nothing found: said once every search answered, and kept while they
  // are read again. Asked, but nothing in the scope could be searched (its
  // encrypted rooms not indexed here): nothing found either.
  const shownEmpty = shown.settled && shown.size === 0;
  const saysNothing =
    !stale && nothingSearched ? decided && !nothingAsked : shownEmpty && !shown.more;
  const saysStillFilling = shownEmpty && shown.filling;
  // The searches' requests, beside the list: a new query not answered yet,
  // and a search whose latest request failed (its rows stay).
  const searching = stale || (!current.answered && !nothingSearched);
  const someMissing = failedSides.some(Boolean);
  const failure = sides.find((side, index) => failedSides[index])?.error;
  // What may have kept a match out: the filters picked. Rooms this device
  // does not index have their own notice above, with its action.
  const emptyStep: EmptyStep | undefined =
    !asPage && shownFilters > 0
      ? { label: 'Change filters', onClick: () => setFiltersOpen(true) }
      : undefined;
  const retry = () =>
    sides.forEach((side, index) => {
      if (failedSides[index]) side.refetch();
    });

  return (
    <Box direction="Column" gap="300">
      {asPage && nothingAsked ? (
        <PageHeroEmpty>
          <PageHeroSection>
            <PageHero
              icon={<Icon size="600" src={Icons.MessageSearch} />}
              title="Search Messages"
              subTitle="Search encrypted and unencrypted rooms by keyword, filter or both."
            />
          </PageHeroSection>
        </PageHeroEmpty>
      ) : (
        <Box alignItems="Center" gap="200">
          <Box grow="Yes" direction="Column" style={{ minWidth: 0 }}>
            <Text size="H5" truncate>
              {term ? `Results for "${term}"` : 'Results'}
            </Text>
            {/* Announced once the search has ended, not at each count on the way. */}
            <Announced aria-busy={searching}>
              {(!nothingSearched || stale) && (
                <SearchStatus
                  rows={shown.size}
                  more={shown.more || !shown.settled}
                  // A new query running over the one before that found
                  // nothing: "Searching…", not that one's "No results".
                  finalEmpty={saysNothing && !stale}
                  fetching={searching}
                />
              )}
            </Announced>
          </Box>
          {(onFullPage || onClose) && (
            <Box shrink="No" alignItems="Center" gap="200" className={css.SearchHeaderButtons}>
              {onFullPage && (
                <IconButton
                  size="300"
                  fill="None"
                  aria-label="Open the full search"
                  onClick={onFullPage}
                >
                  <Icon size="400" src={Icons.External} />
                </IconButton>
              )}
              {onClose && (
                <IconButton size="300" fill="None" aria-label="Close the search" onClick={onClose}>
                  <Icon size="400" src={Icons.Cross} />
                </IconButton>
              )}
            </Box>
          )}
        </Box>
      )}
      {!asPage && (
        <Box alignItems="Center" gap="200" wrap="Wrap" data-testid="side-search-controls">
          <FiltersButton count={shownFilters} onClick={() => setFiltersOpen(true)} />
          <OrderButton
            order={order === SearchOrderBy.Recent ? undefined : order}
            onChange={(next) => {
              const changed = new URLSearchParams(params);
              changed.delete('order');
              if (next) changed.set('order', next);
              changeSearch(changed);
            }}
            allowOldest={allowOldest}
            rankNote={encryptedRooms.length > 0 && otherRooms.length > 0 ? RANK_NOTE : undefined}
            oldestNote={otherRooms.length > 0 ? HOMESERVER_NO_OLDEST : undefined}
            asButton
          />
        </Box>
      )}
      {!asPage && (
        <DrawerOrModal
          open={filtersOpen}
          requestClose={() => setFiltersOpen(false)}
          scope="search-filters"
          label="Search filters"
          modalSize="500"
          modalFlexHeight
        >
          <Box
            direction="Column"
            gap="300"
            style={{ padding: config.space.S400 }}
            data-testid="side-search-filters"
          >
            <Text size="H4">Search filters</Text>
            <SearchHostProvider value={host}>
              <ColumnFilters
                params={params}
                onChange={changeSearch}
                roomList={rooms}
                defaultRoomsFilterName={defaultRoomsFilterName}
                allowOldest={allowOldest}
                rankNote={
                  encryptedRooms.length > 0 && otherRooms.length > 0 ? RANK_NOTE : undefined
                }
                oldestNote={otherRooms.length > 0 ? HOMESERVER_NO_OLDEST : undefined}
                // The order has its own button above the list.
                showOrder={false}
              />
            </SearchHostProvider>
            <Box justifyContent="End">
              <Button size="300" radii="300" onClick={() => setFiltersOpen(false)}>
                <Text size="B300">Done</Text>
              </Button>
            </Box>
          </Box>
        </DrawerOrModal>
      )}
      {/* Said whatever the scope: no encrypted room can be searched here. */}
      {unavailableReason && (
        <Box direction="Column" alignItems="Start" gap="100" data-testid="search-index-unavailable">
          <Text size="T200" priority="300">
            {unavailableReason}
          </Text>
          <Button
            size="300"
            radii="300"
            variant="Secondary"
            fill="Soft"
            onClick={() => openSettings({ page: 'storage', at: 'index' })}
          >
            <Text size="B300">Open Storage Settings</Text>
          </Button>
        </Box>
      )}
      {indexState !== undefined && notIndexed > 0 && !unavailableReason && (
        <Box
          className={css.SearchNotice}
          alignItems="Start"
          gap="200"
          data-testid="side-search-not-indexed"
        >
          <Icon className={css.SearchNoticeIcon} size="100" src={Icons.Info} />
          <Text size="T200" priority="300">
            {notIndexed === 1
              ? '1 encrypted room is not indexed on this device.'
              : `${notIndexed} encrypted rooms are not indexed on this device.`}{' '}
            <button
              type="button"
              className={css.SearchNoticeAction}
              onClick={() => openSettings({ page: 'indexedRooms' })}
            >
              Choose rooms
            </button>
          </Text>
        </Box>
      )}
      {homeserverNote && (
        <Text size="T200" priority="300" data-testid="side-search-left-out">
          {homeserverNote}
        </Text>
      )}
      {someMissing && (
        <Box alignItems="Center" gap="200" data-testid="search-some-missing">
          <Box grow="Yes">
            <Text
              size="T200"
              priority="300"
              title={failure instanceof Error ? failure.message : undefined}
            >
              Some results may be missing.
            </Text>
          </Box>
          <Button
            style={{ flexShrink: 0 }}
            size="300"
            radii="300"
            variant="Secondary"
            fill="None"
            onClick={retry}
          >
            <Text size="B300">Retry</Text>
          </Button>
        </Box>
      )}
      {(saysNothing || saysStillFilling) && (
        <SearchEmpty filling={saysStillFilling} term={term} step={emptyStep} />
      )}
      <Box
        direction="Column"
        gap="300"
        data-testid="search-results"
        aria-busy={stale}
        style={stale ? { opacity: 0.55 } : undefined}
      >
        {runs.map((run) => {
          const room = roomStore.get(run.roomId) ?? shown.roomOf(run.roomId);
          if (!room) return null;
          return (
            <SearchResultGroup
              key={run.key}
              room={room}
              direct={mDirects.has(run.roomId)}
              highlights={shown.highlights}
              searchTerm={shownQuery.term}
              items={run.items}
              onOpen={onOpen}
              debugFilter={shownQuery.debugFilter}
              showReplyContext
              compactHeader={!asPage}
              narrow={!asPage}
              legacyUsernameColor={mDirects.has(run.roomId)}
              hour24Clock={hour24Clock}
              dateFormatString={dateFormatString}
            />
          );
        })}
      </Box>
      {!stale && publicPaused && released.next === 1 && !homeserver.isFetchingNextPage ? (
        <Box
          direction="Column"
          alignItems="Center"
          gap="200"
          style={{ padding: config.space.S300 }}
          data-testid="side-search-further"
        >
          <Text size="T200" priority="300" align="Center">
            More matches may be further back in rooms that are not encrypted.
          </Text>
          <Button
            size="300"
            radii="300"
            variant="Secondary"
            fill="Soft"
            onClick={() => homeserver.fetchNextPage()}
          >
            <Text size="B300">Search further back</Text>
          </Button>
        </Box>
      ) : (
        shown.size > 0 &&
        shown.more && (
          <Box justifyContent="Center" style={{ padding: config.space.S300 }}>
            <Spinner size="300" variant="Secondary" />
          </Box>
        )
      )}
    </Box>
  );
}
