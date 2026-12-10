import React, { RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { hashKey, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import type { InfiniteData } from '@tanstack/react-query';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Badge, Box, Button, Icon, IconButton, Icons, Spinner, Text, config } from 'folds';
import {
  useAccount,
  useReplica,
  useSignIn,
  useStreamItem,
  useStreamValue,
} from '../../../../backend/hooks';
import { useRooms } from '../../../hooks/useRooms';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { mDirectAtom } from '../../../state/mDirectList';
import { decodeSearchParamValueArray } from '../../../pages/pathUtils';
import { DrawerOrModal } from '../../../components/drawer/DrawerOrModal';
import { SettingsModal } from '../../../components/SettingsModal';
import { PageHero, PageHeroEmpty, PageHeroSection } from '../../../components/page';
import { Settings, SettingsPages } from '../../settings';
import {
  MessageSearchParams,
  SearchOrderBy,
  SearchOrderOldest,
  SearchResult,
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
import { OrderButton, SearchPeopleContext } from '../../message-search/SearchFilters';
import {
  stampKey,
  useEncryptedSearchAvailability,
  useSearchIndexState,
} from '../../message-search/searchIndex';
import { SearchResultGroup } from '../../message-search/SearchResultGroup';
import { searchKey } from '../../message-search/searchKeys';
import {
  CURSOR_PAGES,
  CURSOR_PARAM,
  PlaceAnchor,
  SEARCH_KEEP_MS,
  keepPlace,
  placeKey,
  placeOf,
  topRow,
  writeCursor,
} from '../../message-search/searchPlace';
import {
  unchangedSearchGroups,
  usePublicSearchChanges,
} from '../../message-search/usePublicSearchChanges';
import type { IndexState } from '../../../../backend/protocol.gen';
import type { IgnoredUserListContent } from '../../../hooks/useIgnoredUsers';
import { mergeNewest, mergeTurns, runsByRoom } from './mergeSearch';
import { ColumnFilters } from './ColumnFilters';
import { FILTERS_PARAM, sideSearchCarried } from './sideSearch';

/** How long scrolling rests before the cursor in the address follows it. */
const CURSOR_SETTLE_MS = 400;
/** How soon a search that found nothing while history comes in is asked again. */
const FILLING_RECHECK_MS = 3_000;
/**
 * What a search that found nothing says: not final while Dirac still fetches
 * older messages of a room searched (`filling`).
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
      No results found for <b>{`"${term}"`}</b>
    </>
  ) : (
    'No results found for the selected filters.'
  );
}

/** The search index's state last seen, per login. */
const lastIndexStates = new Map<string, IndexState>();

/** What relevance does over both searches, as the sort menu says. */
export const RANK_NOTE =
  'Over encrypted and other rooms: the best of each search first, one from each in turn.';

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
    const row = anchor
      ? scroll.querySelector(
          `[data-testid="search-result"][data-event-id="${CSS.escape(anchor.eventId)}"]`
        )
      : null;
    if (!anchor || !row) return (scrollTop ?? scroll.scrollTop) - scroll.scrollTop;
    return row.getBoundingClientRect().top - scroll.getBoundingClientRect().top - anchor.offset;
  };
  let frame = 0;
  let still = 0;
  let tries = 0;
  const hold = () => {
    const off = away();
    if (Math.abs(off) > 1) {
      scroll.scrollTop += off;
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
  /** What the scope is called among the filters: "Space" or "Home". */
  defaultRoomsFilterName: string;
  /** The members of the room beside, for the pickers of people. */
  people?: readonly string[];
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
  /** Raised when the same search is asked again: it is read anew. */
  again?: number;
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

export function MergedSearch({
  rooms,
  defaultRoomsFilterName,
  people = [],
  scrollRef,
  onClose,
  onFullPage,
  asPage = false,
  again = 0,
}: MergedSearchProps) {
  const account = useAccount();
  const roomStore = useRooms();
  const mDirects = useAtomValue(mDirectAtom);
  const location = useLocation();
  const [params] = useSearchParams();
  const { navigateRoom } = useRoomNavigate();
  const [hour24Clock] = useSetting(settingsAtom, 'hour24Clock');
  const [dateFormatString] = useSetting(settingsAtom, 'dateFormatString');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const ignored = useStreamValue('accountData', { type: 'm.ignored_user_list' }, account) as
    | IgnoredUserListContent
    | null
    | undefined;
  const ignoredSenders = useMemo(() => Object.keys(ignored?.ignored_users ?? {}).sort(), [ignored]);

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
  const encryptedRooms = useMemo(
    () => searched.filter((roomId) => roomStore.get(roomId)?.encrypted === true),
    [searched, roomStore]
  );
  const otherRooms = useMemo(
    () => searched.filter((roomId) => roomStore.get(roomId)?.encrypted !== true),
    [searched, roomStore]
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
  const ready = slot !== undefined && ignored !== undefined;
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

  // Where this list was left, when it is shown again with its pages still in
  // memory (Back to a room whose address holds the search): as it was,
  // without a fetch, following on from there the changes of its rooms.
  // Decided once, as it mounts.
  const queryClient = useQueryClient();
  const thisPlace = placeKey(account, slot, `merged:${location.pathname}`, params);
  const [restored] = useState(() => {
    const kept = placeOf(thisPlace);
    const cached = (on: boolean, key: unknown[]) => !on || !!queryClient.getQueryData(key);
    return kept &&
      slot !== undefined &&
      (encryptedOn || publicOn) &&
      cached(encryptedOn, encryptedKey) &&
      cached(publicOn, publicKey)
      ? { ...kept, keys: [hashKey(encryptedKey), hashKey(publicKey)] }
      : undefined;
  });
  const restoredNow = (key: unknown[]) => !!restored?.keys.includes(hashKey(key));

  const encrypted = useInfiniteQuery({
    enabled: encryptedOn,
    queryKey: encryptedKey,
    gcTime: SEARCH_KEEP_MS,
    refetchOnMount: (query: { queryHash: string }) => !restored?.keys.includes(query.queryHash),
    queryFn: ({ pageParam, signal }) => searchEncrypted(pageParam, signal),
    initialPageParam: '',
    getNextPageParam: (lastPage) => lastPage.nextToken,
  });
  const homeserver = useInfiniteQuery({
    enabled: publicOn,
    queryKey: publicKey,
    gcTime: SEARCH_KEEP_MS,
    refetchOnMount: (query: { queryHash: string }) => !restored?.keys.includes(query.queryHash),
    queryFn: ({ pageParam, signal }) => searchPublic(pageParam, signal),
    initialPageParam: '',
    getNextPageParam: (lastPage) => lastPage.nextToken,
  });
  const sides = [encrypted, homeserver];
  // What a side shows: nothing while it is off; nothing a refresh that
  // failed would have replaced; and from the homeserver, nothing cached from
  // before this list mounted until it is read again (rows may have been
  // deleted meanwhile), unless the list is shown again from memory.
  const shownEncrypted = encryptedOn && !encrypted.isRefetchError ? encrypted.data : undefined;
  const shownPublic =
    publicOn &&
    !homeserver.isRefetchError &&
    (homeserver.isFetchedAfterMount || restoredNow(publicKey))
      ? homeserver.data
      : undefined;
  const shownData = [shownEncrypted, shownPublic];
  const on = [encryptedOn, publicOn];
  const encryptedFilling = encryptedOn && !!shownData[0]?.pages.some((page) => page.filling);

  // Rows of the homeserver's rooms deleted or edited while the list is open
  // go at once, and the list is read again; per room, from the change up to
  // which the search itself checked them.
  const publicGroups = useMemo(
    () => shownData[1]?.pages.flatMap((page) => page.groups) ?? [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shownPublic]
  );
  const publicSeen = useMemo(() => {
    const seen = new Map<string, number>();
    shownData[1]?.pages.forEach((page) =>
      Object.entries(page.seen ?? {}).forEach(([roomId, seq]) =>
        seen.set(roomId, Math.min(seq, seen.get(roomId) ?? seq))
      )
    );
    if (restored && restoredNow(publicKey)) {
      Object.entries(restored.seen).forEach(([roomId, seq]) => seen.set(roomId, seq));
    }
    return seen;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownPublic, restored]);
  const followedChanges = usePublicSearchChanges(
    account,
    slot,
    publicGroups,
    publicSeen,
    (changed) => {
      queryClient.setQueryData<InfiniteData<SearchResult, string>>(
        publicKey,
        (cached) =>
          cached && {
            ...cached,
            pages: cached.pages.map((page) => ({
              ...page,
              groups: unchangedSearchGroups(page.groups, changed),
            })),
          }
      );
      homeserver.refetch();
    }
  );

  // The homeserver's side, after a page that stopped short (filters it
  // cannot apply left out page after page): read further when asked.
  const lastPublic = shownPublic?.pages[shownPublic.pages.length - 1];
  const publicPaused = !!lastPublic?.bounded && !!homeserver.hasNextPage;
  const merged = useMemo(
    () => {
      const mergeSides = sides.map((side, index) => {
        const data = shownData[index];
        const reached = data?.pages.reduce<number | undefined>(
          (at, page) => (page.reached === undefined ? at : Math.min(at ?? Infinity, page.reached)),
          undefined
        );
        return {
          groups: data?.pages.flatMap((page) => page.groups) ?? [],
          // A side not loaded yet holds the list back until its first page;
          // by relevance, one stopped short does not.
          hasMore:
            on[index] &&
            (data === undefined ||
              (!!side.hasNextPage &&
                !(index === 1 && publicPaused && order === SearchOrderBy.Rank))),
          ...(reached !== undefined ? { reached } : {}),
        };
      });
      const result =
        order === SearchOrderBy.Rank
          ? mergeTurns(mergeSides)
          : mergeNewest(mergeSides, order === SearchOrderOldest);
      return { ...result, more: result.more || encryptedFilling };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      shownEncrypted,
      shownPublic,
      encrypted.hasNextPage,
      homeserver.hasNextPage,
      encryptedOn,
      publicOn,
      encryptedFilling,
      publicPaused,
      order,
    ]
  );
  const highlights = useMemo(
    () =>
      Array.from(
        new Set(shownData.flatMap((data) => data?.pages.flatMap((page) => page.highlights) ?? []))
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shownEncrypted, shownPublic]
  );
  const loading = sides.some((side, index) => on[index] && side.isFetching);
  const failed = sides.find((side, index) => on[index] && side.error)?.error;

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
    const before = wasIndexReady.current;
    wasIndexReady.current = indexReady;
    if (indexReady && !before && encryptedOn && encrypted.status === 'error') encrypted.refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [indexReady]);
  // While Dirac still fetches the history of an encrypted room and nothing
  // was found, the index is asked again now and then.
  const emptyWhileFilling = encryptedFilling && merged.rows.length === 0 && !loading;
  useEffect(() => {
    if (!emptyWhileFilling) return undefined;
    const timer = setTimeout(() => encrypted.refetch(), FILLING_RECHECK_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [emptyWhileFilling, shownEncrypted]);

  // The next page of the side that holds the list back, when the end of the
  // list is near (or the list is short).
  useEffect(() => {
    const scroller = scrollRef.current;
    if (merged.next === undefined || !scroller) return undefined;
    const side = sides[merged.next];
    const near = () => scroller.scrollTop + scroller.clientHeight > scroller.scrollHeight - 600;
    const load = () => {
      // The homeserver's side, stopped short, reads further only when asked.
      if (merged.next === 1 && publicPaused) return;
      if (
        near() &&
        shownData[merged.next as number] !== undefined &&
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
  }, [merged, scrollRef]);

  // Back to a list kept in memory: at its place before the first paint. The
  // column's scroll element is attached after this component's first layout
  // effects: a second render binds to it.
  const [bound, setBound] = useState(!restored);
  const holding = useRef(!!restored);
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
    stopHold.current = holdPlace(scroll, restored.scrollTop, restored.anchor, () => {
      holding.current = false;
    });
    return stopHold.current;
    // Once bound, as it mounts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bound]);

  // The cursor: the row the address names (`at`), when the list was not kept
  // in memory, as after a reload; or the top row when the index's state
  // moved and its rows are read again. Pages are read until the row is among
  // those shown, at most `CURSOR_PAGES` of each side, and the list is put
  // back on it.
  const cursor = useRef<string | undefined>(
    restored ? undefined : params.get(CURSOR_PARAM) ?? undefined
  );
  const shownKey = useRef(hashKey(encryptedKey));
  if (shownKey.current !== hashKey(encryptedKey)) {
    shownKey.current = hashKey(encryptedKey);
    const scroll = scrollRef.current;
    const top = scroll && scroll.scrollTop > 8 ? topRow(scroll) : undefined;
    if (top && !cursor.current) cursor.current = top.eventId;
  }
  const loadedPages = sides.reduce(
    (pages, side, index) => pages + (shownData[index]?.pages.length ?? 0),
    0
  );
  useEffect(() => {
    const eventId = cursor.current;
    const scroll = scrollRef.current;
    // Nothing is searched before the login and the index are known.
    if (!eventId || !scroll || loading || (!encryptedOn && !publicOn)) return undefined;
    if (!merged.rows.some((row) => row.item.event.event_id === eventId)) {
      const side = merged.next === undefined ? undefined : sides[merged.next];
      if (side && side.hasNextPage && loadedPages < CURSOR_PAGES * 2) side.fetchNextPage();
      else if (!side || shownData[merged.next as number] !== undefined) cursor.current = undefined;
      return undefined;
    }
    const row = scroll.querySelector<HTMLElement>(
      `[data-testid="search-result"][data-event-id="${CSS.escape(eventId)}"]`
    );
    if (!row) return undefined;
    holding.current = true;
    stopHold.current = holdPlace(scroll, undefined, { eventId, offset: 0 }, () => {
      holding.current = false;
      cursor.current = undefined;
    });
    return stopHold.current;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [merged, loading, loadedPages, scrollRef]);

  // The same search asked again (Enter on the same words): read anew, a
  // search still loading going on, from its top; a place still being
  // restored is given up.
  const lastAgain = useRef(again);
  useEffect(() => {
    if (lastAgain.current === again) return;
    lastAgain.current = again;
    cursor.current = undefined;
    stopHold.current?.();
    holding.current = false;
    const scroll = scrollRef.current;
    if (scroll) scroll.scrollTop = 0;
    writeCursor(undefined);
    if (encryptedOn) encrypted.refetch({ cancelRefetch: false });
    if (publicOn) homeserver.refetch({ cancelRefetch: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [again]);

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
      clearTimeout(timer);
      timer = setTimeout(settled, CURSOR_SETTLE_MS);
    };
    scroll.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      clearTimeout(timer);
      scroll.removeEventListener('scroll', onScroll);
    };
  }, [scrollRef, bound]);
  const leaving = useRef({ thisPlace, publicGroups, followedChanges, rows: merged.rows.length });
  leaving.current = { thisPlace, publicGroups, followedChanges, rows: merged.rows.length };
  const replica = useReplica();
  const signIn = useSignIn();
  useLayoutEffect(
    () => () => {
      const left = leaving.current;
      if (left.rows === 0) return;
      // The change streams of the homeserver's rooms are held while the
      // place is kept, so that what changes meanwhile is known on the way back.
      const stores = [...new Set(left.publicGroups.map(({ roomId }) => roomId))].map((roomId) =>
        replica.store('eventChanges', { roomId }, account, signIn)
      );
      stores.forEach((store) => replica.retain(store));
      keepPlace(left.thisPlace, {
        scrollTop: placeNow.current.scrollTop,
        anchor: placeNow.current.anchor,
        measurements: [],
        seen: left.followedChanges(),
        release: () => stores.forEach((store) => replica.release(store)),
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  const groups = useMemo(() => runsByRoom(merged.rows), [merged]);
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

  return (
    <Box direction="Column" gap="300">
      {settingsOpen && (
        <SettingsModal requestClose={() => setSettingsOpen(false)}>
          <Settings
            initialPage={SettingsPages.SearchPage}
            requestClose={() => setSettingsOpen(false)}
          />
        </SettingsModal>
      )}
      {asPage && nothingAsked ? (
        <PageHeroEmpty>
          <PageHeroSection>
            <PageHero
              icon={<Icon size="600" src={Icons.MessageSearch} />}
              title="Search Messages"
              subTitle="Search encrypted and other rooms together, by words, by filters, or both."
            />
          </PageHeroSection>
        </PageHeroEmpty>
      ) : (
        <Box alignItems="Center" gap="200">
          <Box grow="Yes" direction="Column" style={{ minWidth: 0 }}>
            <Text size="H5" truncate>
              {term ? `Results for "${term}"` : 'Results'}
            </Text>
            {!nothingSearched && (
              <Text size="T200" priority="300" data-testid="search-result-count">
                {resultCountText(merged.rows.length, merged.more)}
              </Text>
            )}
          </Box>
          {onFullPage && (
            <IconButton
              size="300"
              radii="300"
              variant="SurfaceVariant"
              aria-label="Open the full search"
              onClick={onFullPage}
            >
              <Icon size="100" src={Icons.External} />
            </IconButton>
          )}
          {onClose && (
            <IconButton
              size="300"
              radii="300"
              variant="SurfaceVariant"
              aria-label="Close the search"
              onClick={onClose}
            >
              <Icon size="100" src={Icons.Cross} />
            </IconButton>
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
          <SearchPeopleContext.Provider value={people}>
            <Box
              direction="Column"
              gap="300"
              style={{ padding: config.space.S400 }}
              data-testid="side-search-filters"
            >
              <Text size="H4">Search filters</Text>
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
              <Box justifyContent="End">
                <Button size="300" radii="300" onClick={() => setFiltersOpen(false)}>
                  <Text size="B300">Done</Text>
                </Button>
              </Box>
            </Box>
          </SearchPeopleContext.Provider>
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
            onClick={() => setSettingsOpen(true)}
          >
            <Text size="B300">Open Search Settings</Text>
          </Button>
        </Box>
      )}
      {notIndexed > 0 && !unavailableReason && (
        <Box alignItems="Center" gap="200" data-testid="side-search-not-indexed">
          <Box grow="Yes">
            <Text size="T200" priority="300">
              {notIndexed === 1
                ? '1 encrypted room is not indexed on this device'
                : `${notIndexed} encrypted rooms are not indexed on this device`}
            </Text>
          </Box>
          <Button
            style={{ flexShrink: 0, whiteSpace: 'nowrap' }}
            size="300"
            radii="300"
            variant="Secondary"
            fill="None"
            onClick={() => setSettingsOpen(true)}
          >
            <Text size="B300">Choose rooms</Text>
          </Button>
        </Box>
      )}
      {homeserverNote && (
        <Text size="T200" priority="300" data-testid="side-search-left-out">
          {homeserverNote}
        </Text>
      )}
      {failed && (
        <Text size="T200" style={{ color: 'var(--critical)' }}>
          {failed instanceof Error ? failed.message : 'The search failed.'}
        </Text>
      )}
      {!loading &&
        // Asked, but nothing in the scope could be searched (its encrypted
        // rooms not indexed here): nothing found either.
        (!nothingSearched || (ready && !nothingAsked)) &&
        merged.rows.length === 0 &&
        !merged.more && (
          <Text size="T300" priority="300" data-testid="search-no-results">
            {noResultsText(false, term)}
          </Text>
        )}
      {emptyWhileFilling && (
        <Text size="T300" priority="300" data-testid="search-no-results">
          {noResultsText(true, term)}
        </Text>
      )}
      {groups.map((group) => {
        const room = roomStore.get(group.roomId);
        if (!room) return null;
        return (
          <SearchResultGroup
            key={`${group.roomId}:${group.items[0]?.event.event_id}`}
            room={room}
            direct={mDirects.has(group.roomId)}
            highlights={highlights}
            searchTerm={term}
            items={group.items}
            onOpen={(roomId, eventId, threadRootId) => {
              const scroll = scrollRef.current;
              if (scroll) {
                placeNow.current = { scrollTop: scroll.scrollTop, anchor: topRow(scroll, eventId) };
              }
              // Back, or a reload, comes to it.
              writeCursor(eventId);
              if (asPage) navigateRoom(roomId, eventId, undefined, threadRootId);
              else {
                navigateRoom(roomId, eventId, undefined, threadRootId, {
                  search: sideSearchCarried(location.search, eventId),
                });
              }
            }}
            debugFilter={debugFilter}
            showReplyContext
            compactHeader={!asPage}
            narrow={!asPage}
            legacyUsernameColor={mDirects.has(group.roomId)}
            hour24Clock={hour24Clock}
            dateFormatString={dateFormatString}
          />
        );
      })}
      {publicPaused && merged.next === 1 && !homeserver.isFetchingNextPage ? (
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
        (loading || merged.next !== undefined) && (
          <Box justifyContent="Center" style={{ padding: config.space.S300 }}>
            <Spinner size="300" variant="Secondary" />
          </Box>
        )
      )}
    </Box>
  );
}
