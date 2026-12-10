import React, { RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { hashKey, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import type { InfiniteData } from '@tanstack/react-query';
import { useLocation, useSearchParams } from 'react-router-dom';
import { Box, Button, Icon, IconButton, Icons, Spinner, Text, config } from 'folds';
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
import { SettingsModal } from '../../../components/SettingsModal';
import { Settings, SettingsPages } from '../../settings';
import {
  MessageSearchParams,
  SearchOrderBy,
  SearchResult,
  resultCountText,
  useMessageSearch,
} from '../../message-search/useMessageSearch';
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
import type { IgnoredUserListContent } from '../../../hooks/useIgnoredUsers';
import { mergeNewest, runsByRoom } from './mergeSearch';
import { sideSearchCarried } from './sideSearch';

/** How long scrolling rests before the cursor in the address follows it. */
const CURSOR_SETTLE_MS = 400;
/** How soon a search that found nothing while history comes in is asked again. */
const FILLING_RECHECK_MS = 3_000;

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
  /** The joined rooms searched: the space's, or Home's. */
  rooms: string[];
  scrollRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  onFullPage: () => void;
};

/**
 * A search of a whole space beside the room, as one list: the encrypted
 * rooms through this device's index, the others through the homeserver,
 * merged newest first. The filters only the index can apply (mentions,
 * attachments) search only the encrypted rooms; the popover says so.
 */
export function MergedSearch({ rooms, scrollRef, onClose, onFullPage }: MergedSearchProps) {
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

  const term = params.get('term') ?? undefined;
  const hasTypes = params.get('has') ? decodeSearchParamValueArray(params.get('has') ?? '') : [];
  const mentionedUser = params.get('mentionedUser') === 'true';
  const indexOnly = hasTypes.length > 0 || mentionedUser;

  const { encryptedSearchEnabled, unavailableReason } = useEncryptedSearchAvailability();
  const indexState = useSearchIndexState();
  const indexed = useMemo(
    () => new Set((indexState?.rooms ?? []).map((room) => room.roomId)),
    [indexState]
  );
  const encryptedRooms = useMemo(
    () => rooms.filter((roomId) => roomStore.get(roomId)?.encrypted === true),
    [rooms, roomStore]
  );
  const indexUsable = encryptedSearchEnabled && !unavailableReason;
  const searchedEncrypted = useMemo(
    () => (indexUsable ? encryptedRooms.filter((roomId) => indexed.has(roomId)) : []),
    [encryptedRooms, indexed, indexUsable]
  );
  const notIndexed = encryptedRooms.length - searchedEncrypted.length;
  // A filter the homeserver cannot apply leaves its rooms out rather than
  // showing them unfiltered.
  const publicRooms = useMemo(
    () => (indexOnly ? [] : rooms.filter((roomId) => roomStore.get(roomId)?.encrypted !== true)),
    [rooms, roomStore, indexOnly]
  );

  const encryptedParams: MessageSearchParams = {
    kind: 'encrypted',
    term,
    order: SearchOrderBy.Recent,
    rooms: searchedEncrypted,
    ignoredSenders,
    mentionedUser: mentionedUser || undefined,
    hasTypes: hasTypes.length > 0 ? hasTypes : undefined,
  };
  const publicParams: MessageSearchParams = {
    kind: 'unencrypted',
    term,
    order: SearchOrderBy.Recent,
    rooms: publicRooms,
    ignoredSenders,
  };
  const searchEncrypted = useMessageSearch(encryptedParams);
  const searchPublic = useMessageSearch(publicParams);
  // As the full page: kept per login, and what the index found under the
  // stamp of its state; nothing runs before the login and the ignored users
  // are known, so an ignored sender's rows never show for a moment.
  const slot = useStreamItem('accounts', {}, undefined, account)?.slot;
  const ready = slot !== undefined && ignored !== undefined;
  const stamp = stampKey(indexState);
  const searchStamp = stamp !== undefined ? `${stamp}:${indexState?.withheld ?? 0}` : undefined;
  const encryptedOn =
    ready && searchedEncrypted.length > 0 && (!!term || indexOnly) && searchStamp !== undefined;
  const publicOn = ready && publicRooms.length > 0 && !!term;
  const encryptedKey = searchKey(
    account,
    slot,
    searchStamp,
    'encrypted',
    'merged',
    term,
    searchedEncrypted,
    hasTypes,
    mentionedUser,
    ignoredSenders
  );
  const publicKey = searchKey(
    account,
    slot,
    '0',
    'unencrypted',
    'merged',
    term,
    publicRooms,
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

  const merged = useMemo(
    () => {
      const result = mergeNewest(
        sides.map((side, index) => ({
          groups: shownData[index]?.pages.flatMap((page) => page.groups) ?? [],
          // A side not loaded yet holds the list back until its first page.
          hasMore: on[index] && (shownData[index] === undefined || !!side.hasNextPage),
        }))
      );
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
    return holdPlace(scroll, restored.scrollTop, restored.anchor, () => {
      holding.current = false;
    });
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
    return holdPlace(scroll, undefined, { eventId, offset: 0 }, () => {
      holding.current = false;
      cursor.current = undefined;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [merged, loading, loadedPages, scrollRef]);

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
      <Box alignItems="Center" gap="200">
        <Box grow="Yes" direction="Column">
          {term && <Text size="H5" truncate>{`Results for "${term}"`}</Text>}
          {!nothingSearched && (
            <Text size="T200" priority="300">
              {resultCountText(merged.rows.length, merged.more)}
            </Text>
          )}
        </Box>
        <IconButton
          size="300"
          radii="300"
          variant="SurfaceVariant"
          aria-label="Open the full search"
          onClick={onFullPage}
        >
          <Icon size="100" src={Icons.External} />
        </IconButton>
        <IconButton
          size="300"
          radii="300"
          variant="SurfaceVariant"
          aria-label="Close the search"
          onClick={onClose}
        >
          <Icon size="100" src={Icons.Cross} />
        </IconButton>
      </Box>
      {notIndexed > 0 && (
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
      {indexOnly && rooms.length > encryptedRooms.length && (
        <Text size="T200" priority="300">
          The filters search encrypted rooms only.
        </Text>
      )}
      {failed && (
        <Text size="T200" style={{ color: 'var(--critical)' }}>
          {failed instanceof Error ? failed.message : 'The search failed.'}
        </Text>
      )}
      {!loading && !nothingSearched && merged.rows.length === 0 && !merged.more && (
        <Text size="T300" priority="300">
          No results found.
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
              navigateRoom(roomId, eventId, undefined, threadRootId, {
                search: sideSearchCarried(location.search, eventId),
              });
            }}
            showReplyContext
            compactHeader
            narrow
            legacyUsernameColor={mDirects.has(group.roomId)}
            hour24Clock={hour24Clock}
            dateFormatString={dateFormatString}
          />
        );
      })}
      {(loading || merged.next !== undefined) && (
        <Box justifyContent="Center" style={{ padding: config.space.S300 }}>
          <Spinner size="300" variant="Secondary" />
        </Box>
      )}
    </Box>
  );
}
