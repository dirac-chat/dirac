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
import {
  Text,
  Box,
  Icon,
  Icons,
  config,
  Spinner,
  IconButton,
  Line,
  toRem,
  Button,
  Switch,
  color,
} from 'folds';
import { useAtomValue } from 'jotai';
import { useVirtualizer } from '@tanstack/react-virtual';
import { hashKey, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import type { InfiniteData } from '@tanstack/react-query';
import { useLocation, useSearchParams } from 'react-router-dom';
import { PageHero, PageHeroEmpty, PageHeroSection } from '../../components/page';
import { SettingsModal } from '../../components/SettingsModal';
import { useRooms } from '../../hooks/useRooms';
import type { IgnoredUserListContent } from '../../hooks/useIgnoredUsers';
import {
  useAccount,
  useReplica,
  useSignIn,
  useStreamItem,
  useStreamValue,
} from '../../../backend/hooks';
import { searchKey } from './searchKeys';
import { _SearchPathSearchParams } from '../../pages/paths';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { SequenceCard } from '../../components/sequence-card';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { ScrollTopContainer } from '../../components/scroll-top-container';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { decodeSearchParamValueArray, encodeSearchParamValueArray } from '../../pages/pathUtils';
import { allRoomsAtom } from '../../state/room-list/roomList';
import { mDirectAtom } from '../../state/mDirectList';
import { useOpenRoomSettings } from '../../state/hooks/roomSettings';
import { RoomSettingsPage } from '../../state/roomSettings';
import { Settings, SettingsPages } from '../settings';
import {
  MessageSearchParams,
  historyFilling,
  indexFilter,
  resultCountText,
  SearchOrderBy,
  SearchOrderOldest,
  SearchResult,
  useMessageSearch,
} from './useMessageSearch';
import {
  ENCRYPTED_SEARCH_DISABLED_REASON,
  ReactionKind,
  ReactionSearchFilter,
  ReactionSearchPredicate,
  stampKey,
  useEncryptedSearchAvailability,
  useSearchIndexState,
} from './searchIndex';
import { SearchResultGroup } from './SearchResultGroup';
import { SearchInput } from './SearchInput';
import { SearchFilters } from './SearchFilters';
import { VirtualTile } from '../../components/virtualizer';
import { unchangedSearchGroups, usePublicSearchChanges } from './usePublicSearchChanges';
import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import { sideSearchCarried } from '../room/side-search/sideSearch';
import {
  CURSOR_PAGES,
  CURSOR_PARAM,
  SEARCH_KEEP_MS,
  keepPlace,
  PlaceAnchor,
  placeKey,
  placeOf,
  shouldAutoFocusSearch,
  writeCursor,
} from './searchPlace';

const SEARCH_MODE_STORAGE_KEY = 'message_search_mode';
const ENCRYPTED_COUNT_STORAGE_KEY = 'message_search_encrypted_show_count';

type SearchMode = 'unencrypted' | 'encrypted';

/** How long scrolling rests before the search's place is written into the address. */
const CURSOR_SETTLE_MS = 400;

/**
 * The row of `opened`, else the top row on screen, in the scrolling list
 * `scroll`, and where it stands.
 */
const topRow = (scroll: HTMLElement, opened?: string): PlaceAnchor | undefined => {
  const { top } = scroll.getBoundingClientRect();
  const rows = [...scroll.querySelectorAll('[data-testid="search-result"]')];
  const row =
    rows.find((candidate) => opened && candidate.getAttribute('data-event-id') === opened) ??
    rows.find((candidate) => candidate.getBoundingClientRect().bottom > top + 1);
  const eventId = row?.getAttribute('data-event-id');
  return row && eventId ? { eventId, offset: row.getBoundingClientRect().top - top } : undefined;
};

/** How soon a search that found nothing while history comes in is asked again. */
const FILLING_RECHECK_MS = 3_000;

/**
 * What a search that found nothing says: not final while the index is
 * still updating, or while Dirac still fetches older messages of a room
 * searched (`filling`).
 */
function noResultsText(withheld: boolean, filling: boolean, term?: string): React.ReactNode {
  if (withheld) return 'The search index is still updating.';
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

type RoomKind = { encrypted: boolean; isSpace: boolean };

/**
 * Whether each room is encrypted and whether it is a space: what decides
 * which search a room goes to. A new copy comes only when one of them
 * changes, or a room comes or goes, not with every new message.
 */
const useRoomKinds = (): ReadonlyMap<string, RoomKind> => {
  const replica = useReplica();
  const account = useAccount();
  const signIn = useSignIn();
  const store = useMemo(
    () => replica.store('rooms', {}, account, signIn),
    [replica, account, signIn]
  );
  const get = useCallback(
    () =>
      store
        .all()
        .map((room) => `${room.roomId} ${room.encrypted} ${room.isSpace}`)
        .join('\n'),
    [store]
  );
  const key = useSyncExternalStore(store.subscribe, get);
  return useMemo(
    () =>
      new Map(
        key
          .split('\n')
          .filter(Boolean)
          .map((line): [string, RoomKind] => {
            const [roomId, encrypted, isSpace] = line.split(' ');
            return [roomId, { encrypted: encrypted === 'true', isSpace: isSpace === 'true' }];
          })
      ),
    [key]
  );
};

const useSearchPathSearchParams = (searchParams: URLSearchParams): _SearchPathSearchParams =>
  useMemo(
    () => ({
      global: searchParams.get('global') ?? undefined,
      mode: searchParams.get('mode') ?? undefined,
      term: searchParams.get('term') ?? undefined,
      order: searchParams.get('order') ?? undefined,
      rooms: searchParams.get('rooms') ?? undefined,
      senders: searchParams.get('senders') ?? undefined,
      mentions: searchParams.get('mentions') ?? undefined,
      reactions: searchParams.get('reactions') ?? undefined,
      domains: searchParams.get('domains') ?? undefined,
      mentionedUser: searchParams.get('mentionedUser') ?? undefined,
      mentionedRoom: searchParams.get('mentionedRoom') ?? undefined,
      has: searchParams.get('has') ?? undefined,
      afterTs: searchParams.get('afterTs') ?? undefined,
      beforeTs: searchParams.get('beforeTs') ?? undefined,
    }),
    [searchParams]
  );

const parseTimestampSearchParam = (value?: string): number | undefined => {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return undefined;
  return parsed;
};

const formatDateTimeLocal = (timestamp?: number): string => {
  if (typeof timestamp !== 'number') return '';

  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');

  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
};

const isReactionKind = (value: unknown): value is ReactionKind =>
  value === 'unicode' || value === 'custom';

const parseReactionSelection = (
  value: unknown
): {
  canonicalKey: string;
  reactionKind?: ReactionKind;
  reactionUnicode?: string;
  reactionMxcUrl?: string;
  shortcode?: string;
} | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

  const record = value as Record<string, unknown>;
  const canonicalKey = typeof record.canonicalKey === 'string' ? record.canonicalKey : undefined;
  if (!canonicalKey) return null;

  return {
    canonicalKey,
    reactionKind: isReactionKind(record.reactionKind) ? record.reactionKind : undefined,
    reactionUnicode:
      typeof record.reactionUnicode === 'string' ? record.reactionUnicode : undefined,
    reactionMxcUrl: typeof record.reactionMxcUrl === 'string' ? record.reactionMxcUrl : undefined,
    shortcode: typeof record.shortcode === 'string' ? record.shortcode : undefined,
  };
};

const parseReactionPredicate = (value: unknown): ReactionSearchPredicate | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

  const record = value as Record<string, unknown>;
  const sender = typeof record.sender === 'string' ? record.sender : undefined;
  const reactions = Array.isArray(record.reactions)
    ? record.reactions
        .map((item) => parseReactionSelection(item))
        .filter(
          (
            item
          ): item is {
            canonicalKey: string;
            reactionKind?: ReactionKind;
            reactionUnicode?: string;
            reactionMxcUrl?: string;
            shortcode?: string;
          } => !!item
        )
    : [];

  // Backward compatibility with the previous single-reaction predicate shape.
  const legacySelection = parseReactionSelection(record);
  if (reactions.length === 0 && legacySelection) {
    reactions.push(legacySelection);
  }

  if (reactions.length === 0 && !sender) return null;

  return {
    sender,
    reactions: reactions.length > 0 ? reactions : undefined,
  };
};

const parseReactionSearchParam = (value?: string): ReactionSearchFilter | undefined => {
  if (!value) return undefined;

  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return undefined;

    const predicates = parsed
      .map((item) => parseReactionPredicate(item))
      .filter((item): item is ReactionSearchPredicate => !!item);

    if (predicates.length === 0) return undefined;
    return { predicates };
  } catch {
    return undefined;
  }
};

const stringifyReactionSearchParam = (reactions?: ReactionSearchFilter): string | undefined => {
  if (!reactions || reactions.predicates.length === 0) return undefined;
  return JSON.stringify(reactions.predicates);
};

const getStoredSearchMode = (): SearchMode => {
  const mode = window.localStorage.getItem(SEARCH_MODE_STORAGE_KEY);
  return mode === 'encrypted' ? 'encrypted' : 'unencrypted';
};

const getStoredEncryptedCountPreference = (): boolean =>
  window.localStorage.getItem(ENCRYPTED_COUNT_STORAGE_KEY) !== 'false';

const parseSearchMode = (value?: string): SearchMode | undefined => {
  if (value === 'encrypted' || value === 'unencrypted') return value;
  return undefined;
};

function SearchModeTabs({
  value,
  onChange,
  encryptedUnavailable,
}: {
  value: SearchMode;
  onChange: (mode: SearchMode) => void;
  encryptedUnavailable?: boolean;
}) {
  return (
    <Box
      role="tablist"
      aria-label="Message search mode"
      alignItems="End"
      style={{
        borderBottom: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
      }}
    >
      {(
        [
          ['unencrypted', 'Unencrypted Channels'],
          ['encrypted', 'Encrypted Channels'],
        ] as const
      ).map(([mode, label]) => {
        const selected = value === mode;
        const showWarning = mode === 'encrypted' && encryptedUnavailable;

        return (
          <button
            key={mode}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => onChange(mode)}
            style={{
              flex: 1,
              border: 'none',
              borderBottom: `${config.borderWidth.B400} solid ${
                selected ? 'currentColor' : 'transparent'
              }`,
              background: 'transparent',
              padding: `${config.space.S200} ${config.space.S300}`,
              cursor: 'pointer',
              font: 'inherit',
              // The colors follow the theme: a fixed light gray is unreadable
              // on a light background.
              color: 'inherit',
              opacity: selected ? 1 : config.opacity.P300,
              fontWeight: selected ? config.fontWeight.W600 : config.fontWeight.W500,
            }}
          >
            <Box alignItems="Center" justifyContent="Center" gap="100">
              <Text size="B300" align="Center">
                {label}
              </Text>
              {showWarning && <Icon size="100" src={Icons.Warning} />}
            </Box>
          </button>
        );
      })}
    </Box>
  );
}

/** The search shown in a column beside a room, its bar in the room's header. */
export type SearchColumnControls = {
  onClose: () => void;
  onFullPage: () => void;
};

type MessageSearchProps = {
  defaultRoomsFilterName: string;
  allowGlobal?: boolean;
  rooms: string[];
  senders?: string[];
  scrollRef: RefObject<HTMLDivElement | null>;
  column?: SearchColumnControls;
};
export function MessageSearch({
  defaultRoomsFilterName,
  allowGlobal,
  rooms,
  senders,
  scrollRef,
  column,
}: MessageSearchProps) {
  const account = useAccount();
  const ignored = useStreamValue('accountData', { type: 'm.ignored_user_list' }, account) as
    | IgnoredUserListContent
    | null
    | undefined;
  const ignoredSenders = useMemo(() => Object.keys(ignored?.ignored_users ?? {}).sort(), [ignored]);
  const roomStore = useRooms();
  const roomKinds = useRoomKinds();
  const mDirects = useAtomValue(mDirectAtom);
  const joinedRooms = useAtomValue(allRoomsAtom);
  // Everything that is a room and not a direct chat.
  const allRooms = useMemo(
    () =>
      joinedRooms.filter((roomId) => {
        const room = roomKinds.get(roomId);
        return !!room && !room.isSpace && !mDirects.has(roomId);
      }),
    [joinedRooms, roomKinds, mDirects]
  );
  const [hour24Clock] = useSetting(settingsAtom, 'hour24Clock');
  const [dateFormatString] = useSetting(settingsAtom, 'dateFormatString');
  const {
    encryptedSearchEnabled: encryptedSearchIndex,
    loading: encryptedSearchAvailabilityLoading,
    unavailableReason: encryptedSearchUnavailableReason,
  } = useEncryptedSearchAvailability();
  const openRoomSettings = useOpenRoomSettings();
  const [searchMode, setSearchMode] = useState<SearchMode>(getStoredSearchMode);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [showResultCount, setShowResultCount] = useState(getStoredEncryptedCountPreference);

  useEffect(() => {
    window.localStorage.setItem(SEARCH_MODE_STORAGE_KEY, searchMode);
  }, [searchMode]);
  useEffect(() => {
    window.localStorage.setItem(ENCRYPTED_COUNT_STORAGE_KEY, String(showResultCount));
  }, [showResultCount]);

  const encryptedRoomsInScope = useMemo(
    () => rooms.filter((roomId) => roomKinds.get(roomId)?.encrypted === true),
    [roomKinds, rooms]
  );
  const unencryptedRoomsInScope = useMemo(
    () => rooms.filter((roomId) => roomKinds.get(roomId)?.encrypted !== true),
    [roomKinds, rooms]
  );
  const allEncryptedRooms = useMemo(
    () => allRooms.filter((roomId) => roomKinds.get(roomId)?.encrypted === true),
    [roomKinds, allRooms]
  );
  const allUnencryptedRooms = useMemo(
    () => allRooms.filter((roomId) => roomKinds.get(roomId)?.encrypted !== true),
    [roomKinds, allRooms]
  );

  const searchInputRef = useRef<HTMLInputElement>(null);
  const scrollTopAnchorRef = useRef<HTMLDivElement>(null);
  const encryptedRefreshRetryKeyRef = useRef<string>(undefined);
  const [searchParams, setRouteSearchParams] = useSearchParams();
  // A changed search starts at its top: the cursor goes.
  const setSearchParams = useCallback(
    (change: (prev: URLSearchParams) => URLSearchParams) =>
      setRouteSearchParams((prev) => {
        const next = change(prev);
        next.delete(CURSOR_PARAM);
        return next;
      }),
    [setRouteSearchParams]
  );
  const searchPathSearchParams = useSearchPathSearchParams(searchParams);
  // Beside a room the filters open over it, asked for by the bar or here.
  const [filtersOpen, setFiltersOpen] = useState(() => searchParams.get('filters') === '1');
  const { navigateRoom } = useRoomNavigate();
  const isGlobal = searchPathSearchParams.global === 'true';
  const routeSearchMode = parseSearchMode(searchPathSearchParams.mode);

  useEffect(() => {
    if (routeSearchMode && routeSearchMode !== searchMode) {
      setSearchMode(routeSearchMode);
    }
  }, [routeSearchMode, searchMode]);

  useEffect(() => {
    if (searchInputRef.current) {
      searchInputRef.current.value = searchPathSearchParams.term ?? '';
    }
  }, [searchPathSearchParams.term]);

  const scopeRooms = searchMode === 'encrypted' ? encryptedRoomsInScope : unencryptedRoomsInScope;
  const globalRooms = searchMode === 'encrypted' ? allEncryptedRooms : allUnencryptedRooms;
  const roomList = isGlobal ? globalRooms : scopeRooms;
  const singleEncryptedScopeRoomId =
    encryptedRoomsInScope.length === 1 ? encryptedRoomsInScope[0] : undefined;

  const searchParamRooms = useMemo(() => {
    if (searchPathSearchParams.rooms) {
      const joinedRoomIds = decodeSearchParamValueArray(searchPathSearchParams.rooms).filter(
        (rId) => roomList.includes(rId)
      );
      return joinedRoomIds.length > 0 ? joinedRoomIds : undefined;
    }
    return undefined;
  }, [roomList, searchPathSearchParams.rooms]);
  const searchParamsSenders = useMemo(() => {
    if (searchPathSearchParams.senders) {
      return decodeSearchParamValueArray(searchPathSearchParams.senders);
    }
    return undefined;
  }, [searchPathSearchParams.senders]);
  const searchParamsMentions = useMemo(() => {
    if (searchPathSearchParams.mentions) {
      return decodeSearchParamValueArray(searchPathSearchParams.mentions);
    }
    return undefined;
  }, [searchPathSearchParams.mentions]);
  const searchParamsHasTypes = useMemo(() => {
    if (searchPathSearchParams.has) {
      return decodeSearchParamValueArray(searchPathSearchParams.has);
    }
    return undefined;
  }, [searchPathSearchParams.has]);
  const searchParamsDomains = useMemo(() => {
    if (searchPathSearchParams.domains) {
      return decodeSearchParamValueArray(searchPathSearchParams.domains);
    }
    return undefined;
  }, [searchPathSearchParams.domains]);
  const searchParamsReactions = useMemo(
    () => parseReactionSearchParam(searchPathSearchParams.reactions),
    [searchPathSearchParams.reactions]
  );
  const afterTs = useMemo(
    () => parseTimestampSearchParam(searchPathSearchParams.afterTs),
    [searchPathSearchParams.afterTs]
  );
  const beforeTs = useMemo(
    () => parseTimestampSearchParam(searchPathSearchParams.beforeTs),
    [searchPathSearchParams.beforeTs]
  );
  const afterDateTime = useMemo(() => formatDateTimeLocal(afterTs), [afterTs]);
  const beforeDateTime = useMemo(() => formatDateTimeLocal(beforeTs), [beforeTs]);

  const effectiveRooms = searchParamRooms ?? roomList;
  const encryptedSearchDisabled = searchMode === 'encrypted' && !encryptedSearchIndex;
  const encryptedSearchUnavailable =
    searchMode === 'encrypted' && !!encryptedSearchUnavailableReason;
  const encryptedSearchStarting = searchMode === 'encrypted' && encryptedSearchAvailabilityLoading;
  const showSearch =
    !encryptedSearchDisabled && !encryptedSearchUnavailable && !encryptedSearchStarting;
  const noRoomsInScope = effectiveRooms.length === 0;
  const hasEncryptedFilters =
    searchPathSearchParams.mentionedUser === 'true' ||
    searchPathSearchParams.mentionedRoom === 'true' ||
    !!(searchParamsSenders && searchParamsSenders.length > 0) ||
    !!(searchParamsMentions && searchParamsMentions.length > 0) ||
    !!(searchParamsDomains && searchParamsDomains.length > 0) ||
    !!(searchParamsReactions && searchParamsReactions.predicates.length > 0) ||
    !!(searchParamsHasTypes && searchParamsHasTypes.length > 0) ||
    typeof afterTs === 'number' ||
    typeof beforeTs === 'number';
  let normalizedOrder = searchPathSearchParams.order ?? SearchOrderBy.Recent;
  if (searchMode === 'unencrypted' && searchPathSearchParams.order === SearchOrderOldest) {
    normalizedOrder = SearchOrderBy.Recent;
  } else if (
    searchMode === 'encrypted' &&
    !searchPathSearchParams.term &&
    hasEncryptedFilters &&
    searchPathSearchParams.order === SearchOrderBy.Rank
  ) {
    normalizedOrder = SearchOrderBy.Recent;
  }

  const msgSearchParams: MessageSearchParams = useMemo(
    () => ({
      kind: searchMode,
      term: searchPathSearchParams.term,
      order: normalizedOrder,
      rooms: effectiveRooms,
      senders: searchParamsSenders ?? senders,
      ignoredSenders,
      mentionedUserIds: searchMode === 'encrypted' ? searchParamsMentions : undefined,
      domains: searchMode === 'encrypted' ? searchParamsDomains : undefined,
      reactions: searchMode === 'encrypted' ? searchParamsReactions : undefined,
      mentionedUser:
        searchMode === 'encrypted' ? searchPathSearchParams.mentionedUser === 'true' : undefined,
      mentionedRoom:
        searchMode === 'encrypted' ? searchPathSearchParams.mentionedRoom === 'true' : undefined,
      hasTypes: searchMode === 'encrypted' ? searchParamsHasTypes : undefined,
      afterTs: searchMode === 'encrypted' ? afterTs : undefined,
      beforeTs: searchMode === 'encrypted' ? beforeTs : undefined,
    }),
    [
      searchMode,
      searchPathSearchParams.term,
      searchPathSearchParams.mentionedUser,
      searchPathSearchParams.mentionedRoom,
      normalizedOrder,
      effectiveRooms,
      searchParamsSenders,
      searchParamsMentions,
      searchParamsDomains,
      searchParamsReactions,
      searchParamsHasTypes,
      afterTs,
      beforeTs,
      senders,
      ignoredSenders,
    ]
  );

  const debugFilter = useMemo(
    () => (msgSearchParams.kind === 'encrypted' ? indexFilter(msgSearchParams) : undefined),
    [msgSearchParams]
  );
  const searchMessages = useMessageSearch(msgSearchParams);
  // Results are kept per login, and, from this device's index, under the
  // stamp of its state (`stampKey`): what was found before something left
  // what may be shown, or in another session, is never shown again, here
  // or after coming back. While the index cannot be read nothing found
  // before is shown and nothing is searched.
  const slot = useStreamItem('accounts', {}, undefined, account)?.slot;
  const indexState = useSearchIndexState();
  const stamp = searchMode === 'encrypted' ? stampKey(indexState) : '0';
  const roomsWithheld = searchMode === 'encrypted' && (indexState?.withheld ?? 0) > 0;
  // A room released again does not move the stamp: what was read while it
  // was withheld left it out, so the search runs again when fewer rooms
  // are withheld.
  const searchStamp =
    searchMode === 'encrypted' && stamp !== undefined
      ? `${stamp}:${indexState?.withheld ?? 0}`
      : stamp;
  const searchEnabled =
    slot !== undefined &&
    ignored !== undefined &&
    stamp !== undefined &&
    !encryptedSearchDisabled &&
    !encryptedSearchUnavailable &&
    !noRoomsInScope &&
    (searchMode === 'unencrypted'
      ? !!msgSearchParams.term
      : !!msgSearchParams.term || hasEncryptedFilters);

  const queryKey = searchKey(
    account,
    slot,
    searchStamp,
    msgSearchParams.kind,
    msgSearchParams.term,
    msgSearchParams.order,
    msgSearchParams.rooms,
    msgSearchParams.senders,
    ignoredSenders,
    msgSearchParams.mentionedUserIds,
    msgSearchParams.domains,
    msgSearchParams.reactions,
    msgSearchParams.mentionedUser,
    msgSearchParams.mentionedRoom,
    msgSearchParams.hasTypes,
    msgSearchParams.afterTs,
    msgSearchParams.beforeTs
  );
  const queryHash = hashKey(queryKey);
  const queryClient = useQueryClient();
  // Where this search was left, when it is shown again with its pages still
  // in memory (Back from a result): shown as it was, without a fetch. Decided
  // once, as it mounts.
  const location = useLocation();
  const thisPlace = placeKey(account, slot, location.pathname, searchParams);
  const [restored] = useState(() => {
    const kept = placeOf(thisPlace);
    return kept && slot !== undefined && queryClient.getQueryData(queryKey) !== undefined
      ? { ...kept, queryHash }
      : undefined;
  });
  const restoredNow = restored?.queryHash === queryHash;

  const {
    status: searchStatus,
    data: found,
    error,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    isRefetchError,
    isFetchedAfterMount,
    isFetching,
    dataUpdatedAt,
    refetch,
  } = useInfiniteQuery({
    enabled: searchEnabled,
    queryKey,
    // Kept through a visit to a room; a search shown again from memory is
    // not read again.
    gcTime: SEARCH_KEEP_MS,
    refetchOnMount: (query: { queryHash: string }) =>
      !(restored && query.queryHash === restored.queryHash),
    queryFn: ({ pageParam, signal }) => searchMessages(pageParam, signal),
    initialPageParam: '',
    getNextPageParam: (lastPage) => lastPage.nextToken,
  });
  // Public cached rows may have been deleted while this search was closed.
  // A search shown again from memory follows them from where it was left.
  const waitingForPublicSearch =
    searchMode === 'unencrypted' &&
    !isFetchedAfterMount &&
    searchStatus === 'success' &&
    !restoredNow;
  const status = waitingForPublicSearch ? 'pending' : searchStatus;
  // What a refresh that failed would have replaced is not shown either, nor
  // anything while the search cannot run.
  const data = isRefetchError || !searchEnabled || waitingForPublicSearch ? undefined : found;
  // The groups shown: a room no longer in the room list shows none.
  const groups = useMemo(() => {
    const all = (data?.pages.flatMap((result) => result.groups) ?? []).filter(({ roomId }) =>
      roomKinds.has(roomId)
    );
    if (searchMode === 'encrypted') return all;
    const seen = new Set<string>();
    return all
      .map((group) => ({
        ...group,
        items: group.items.filter(({ event }) => {
          if (seen.has(event.event_id)) return false;
          seen.add(event.event_id);
          return true;
        }),
      }))
      .filter(({ items }) => items.length > 0);
  }, [data, searchMode, roomKinds]);
  // Per room, the change up to which the public search checked what it shows.
  const publicSeen = useMemo(() => {
    const seen = new Map<string, number>();
    if (searchMode !== 'unencrypted') return seen;
    data?.pages.forEach((page) =>
      Object.entries(page.seen ?? {}).forEach(([roomId, seq]) =>
        seen.set(roomId, Math.min(seq, seen.get(roomId) ?? seq))
      )
    );
    // Shown again from memory: followed on from where it was left.
    if (restored && restoredNow) {
      Object.entries(restored.seen).forEach(([roomId, seq]) => seen.set(roomId, seq));
    }
    return seen;
  }, [data, searchMode, restored, restoredNow]);
  const followedChanges = usePublicSearchChanges(
    account,
    slot,
    searchMode === 'unencrypted' ? groups : [],
    publicSeen,
    (changed) => {
      queryClient.setQueriesData<InfiniteData<SearchResult, string>>(
        { queryKey: searchKey(account, slot, '0', 'unencrypted') },
        (cached) =>
          cached && {
            ...cached,
            pages: cached.pages.map((page) => ({
              ...page,
              groups: unchangedSearchGroups(page.groups, changed),
            })),
          }
      );
      refetch();
    }
  );
  // The rows on screen. While Dirac still fetches the history of a room
  // searched, or more pages can load, more can come: the count says so.
  const shownRows = groups.reduce((rows, group) => rows + group.items.length, 0);
  const dataFilling = searchMode === 'encrypted' && !!data?.pages.some((page) => page.filling);
  const filling = searchMode === 'encrypted' && historyFilling(indexState, msgSearchParams.rooms);
  const moreCanLoad = !!hasNextPage || dataFilling;
  const showCount = data !== undefined && (searchMode === 'unencrypted' || showResultCount);
  const highlights = useMemo(() => {
    const mixed = data?.pages.flatMap((result) => result.highlights);
    return Array.from(new Set(mixed));
  }, [data]);
  const encryptedSearchRetryKey = useMemo(
    () =>
      JSON.stringify([
        searchMode,
        msgSearchParams.term,
        msgSearchParams.order,
        msgSearchParams.rooms,
        msgSearchParams.senders,
        msgSearchParams.mentionedUserIds,
        msgSearchParams.domains,
        msgSearchParams.reactions,
        msgSearchParams.mentionedUser,
        msgSearchParams.mentionedRoom,
        msgSearchParams.hasTypes,
        msgSearchParams.afterTs,
        msgSearchParams.beforeTs,
      ]),
    [searchMode, msgSearchParams]
  );

  const virtualizer = useVirtualizer({
    count: groups.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 40,
    overscan: 1,
    initialOffset: restored?.scrollTop,
    initialMeasurementsCache: restored?.measurements,
    // Its rows are drawn in the first frame, before the list is measured.
    initialRect: restored ? { width: 0, height: window.innerHeight } : undefined,
  });
  const vItems = virtualizer.getVirtualItems();

  // Back to a search kept in memory: at its place before the first paint.
  // The page's scroll element is attached after this component's first
  // layout effects, and nothing else draws it again (nothing is fetched): a
  // second render, before the paint, binds the list to it.
  // Some engines (WebKit) lay out the rows below only in the next frames,
  // and hold the offset short of it meanwhile: it is put back each frame
  // until it stays.
  const [bound, setBound] = useState(!restored);
  const restoringPlace = useRef(!!restored);
  useLayoutEffect(() => {
    if (!bound) {
      setBound(true);
      return undefined;
    }
    const scroll = scrollRef.current;
    if (!restored || !scroll) {
      restoringPlace.current = false;
      return undefined;
    }
    const target = restored.scrollTop;
    const { anchor } = restored;
    scroll.scrollTop = target;
    // How far the list is from where it was left: by its top row where it
    // is drawn, else by the offset.
    const away = () => {
      const row = anchor
        ? scroll.querySelector(
            `[data-testid="search-result"][data-event-id="${CSS.escape(anchor.eventId)}"]`
          )
        : null;
      if (!anchor || !row) return target - scroll.scrollTop;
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
        restoringPlace.current = false;
        return;
      }
      frame = requestAnimationFrame(hold);
    };
    frame = requestAnimationFrame(hold);
    return () => cancelAnimationFrame(frame);
    // Once bound, as it mounts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bound]);

  // The search's cursor: the result the address names (`at`), when the
  // search was not kept in memory, as after a reload. Its pages are read
  // until it is among them, at most `CURSOR_PAGES`, and the list opens
  // there; until then the cursor is not written over. It is the cursor of
  // the search it came with: a search changed meanwhile starts at its top.
  // (Named by its address alone: the login may become known only later.)
  const thisSearch = placeKey(account, undefined, location.pathname, searchParams);
  const [cursorOf] = useState(() =>
    restored ? undefined : { search: thisSearch, eventId: searchParams.get(CURSOR_PARAM) }
  );
  const cursor = cursorOf?.search === thisSearch ? cursorOf.eventId ?? undefined : undefined;
  const cursorPending = useRef(!!cursor);
  if (cursorPending.current && !cursor) cursorPending.current = false;
  const loadedPages = data?.pages.length ?? 0;
  useEffect(() => {
    if (!cursorPending.current || !cursor || status !== 'success') return;
    const index = groups.findIndex((group) =>
      group.items.some((item) => item.event.event_id === cursor)
    );
    if (index < 0) {
      if (hasNextPage && loadedPages < CURSOR_PAGES) {
        if (!isFetching) fetchNextPage();
      } else if (!isFetching) {
        cursorPending.current = false;
      }
      return;
    }
    virtualizer.scrollToIndex(index, { align: 'start' });
    // Then onto the row itself, again each frame while the rows around it
    // are measured, until it holds still at the top.
    let frame = 0;
    let still = 0;
    let tries = 0;
    const settle = () => {
      const scroll = scrollRef.current;
      const row = scroll?.querySelector(
        `[data-testid="search-result"][data-event-id="${CSS.escape(cursor)}"]`
      );
      if (scroll && row) {
        const off = row.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
        if (Math.abs(off) > 1) {
          scroll.scrollTop += off;
          still = 0;
        } else {
          still += 1;
        }
      }
      tries += 1;
      if (still >= 3 || tries > 60) {
        cursorPending.current = false;
        return;
      }
      frame = requestAnimationFrame(settle);
    };
    frame = requestAnimationFrame(settle);
    // eslint-disable-next-line consistent-return
    return () => cancelAnimationFrame(frame);
  }, [
    cursor,
    groups,
    status,
    hasNextPage,
    isFetching,
    loadedPages,
    fetchNextPage,
    virtualizer,
    scrollRef,
  ]);

  // Where the list is, as it is scrolled; written into the address as the
  // cursor once scrolling stops, never while it goes on.
  const placeNow = useRef<{ scrollTop: number; anchor?: PlaceAnchor }>({
    scrollTop: restored?.scrollTop ?? 0,
    anchor: restored?.anchor,
  });
  // The place by the row opened, when the search is left for it.
  const notePlace = useCallback(
    (opened?: string) => {
      const scroll = scrollRef.current;
      if (scroll) {
        placeNow.current = { scrollTop: scroll.scrollTop, anchor: topRow(scroll, opened) };
      }
    },
    [scrollRef]
  );
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = () => {
      if (cursorPending.current || restoringPlace.current) return;
      if (scroll.scrollTop < 8) {
        writeCursor(undefined);
        return;
      }
      const eventId = topRow(scroll)?.eventId;
      if (eventId) writeCursor(eventId);
    };
    const onScroll = () => {
      notePlace(undefined);
      clearTimeout(timer);
      timer = setTimeout(settled, CURSOR_SETTLE_MS);
    };
    scroll.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      clearTimeout(timer);
      scroll.removeEventListener('scroll', onScroll);
    };
  }, [scrollRef, notePlace]);

  // Where the search is left, for the way back to it: kept as it goes, with
  // the change streams of its rooms held so that what changes meanwhile is
  // known when it is shown again.
  const leaving = useRef({ thisPlace, groups, searchMode, followedChanges });
  leaving.current = { thisPlace, groups, searchMode, followedChanges };
  const replica = useReplica();
  const signIn = useSignIn();
  useLayoutEffect(
    () => () => {
      const left = leaving.current;
      if (left.groups.length === 0) return;
      const stores =
        left.searchMode === 'unencrypted'
          ? [...new Set(left.groups.map(({ roomId }) => roomId))].map((roomId) =>
              replica.store('eventChanges', { roomId }, account, signIn)
            )
          : [];
      stores.forEach((store) => replica.retain(store));
      keepPlace(left.thisPlace, {
        scrollTop: placeNow.current.scrollTop,
        anchor: placeNow.current.anchor,
        measurements: virtualizer.measurementsCache.slice(),
        seen: left.searchMode === 'unencrypted' ? left.followedChanges() : {},
        release: () => stores.forEach((store) => replica.release(store)),
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  const handleSearch = (term: string) => {
    if (term === searchPathSearchParams.term) {
      // A search still loading goes on: asking again would start it over.
      refetch({ cancelRefetch: false });
      return;
    }
    setSearchParams((prevParams) => {
      const newParams = new URLSearchParams(prevParams);
      newParams.delete('term');
      newParams.append('term', term);
      return newParams;
    });
  };
  const handleSearchClear = () => {
    if (searchInputRef.current) {
      searchInputRef.current.value = '';
    }
    setSearchParams((prevParams) => {
      const newParams = new URLSearchParams(prevParams);
      newParams.delete('term');
      return newParams;
    });
  };

  const handleSelectedRoomsChange = (selectedRooms?: string[]) => {
    setSearchParams((prevParams) => {
      const newParams = new URLSearchParams(prevParams);
      newParams.delete('rooms');
      if (selectedRooms && selectedRooms.length > 0) {
        newParams.append('rooms', encodeSearchParamValueArray(selectedRooms));
      }
      return newParams;
    });
  };
  const handleGlobalChange = (global?: boolean) => {
    setSearchParams((prevParams) => {
      const newParams = new URLSearchParams(prevParams);
      newParams.delete('global');
      newParams.delete('rooms');
      if (global) {
        newParams.append('global', 'true');
      }
      return newParams;
    });
  };

  const handleOrderChange = (order?: string) => {
    setSearchParams((prevParams) => {
      const newParams = new URLSearchParams(prevParams);
      newParams.delete('order');
      if (order) {
        newParams.append('order', order);
      }
      return newParams;
    });
  };
  const handleSelectedSendersChange = (selectedSenders?: string[]) => {
    setSearchParams((prevParams) => {
      const newParams = new URLSearchParams(prevParams);
      newParams.delete('senders');
      if (selectedSenders && selectedSenders.length > 0) {
        newParams.append('senders', encodeSearchParamValueArray(selectedSenders));
      }
      return newParams;
    });
  };
  const handleSelectedMentionsChange = (selectedMentions?: string[]) => {
    setSearchParams((prevParams) => {
      const newParams = new URLSearchParams(prevParams);
      newParams.delete('mentions');
      if (selectedMentions && selectedMentions.length > 0) {
        newParams.append('mentions', encodeSearchParamValueArray(selectedMentions));
      }
      return newParams;
    });
  };
  const handleReactionFiltersChange = (reactions?: ReactionSearchFilter) => {
    setSearchParams((prevParams) => {
      const newParams = new URLSearchParams(prevParams);
      newParams.delete('reactions');
      const encoded = stringifyReactionSearchParam(reactions);
      if (encoded) {
        newParams.append('reactions', encoded);
      }
      return newParams;
    });
  };
  const handleSelectedDomainsChange = (domains?: string[]) => {
    setSearchParams((prevParams) => {
      const newParams = new URLSearchParams(prevParams);
      newParams.delete('domains');
      if (domains && domains.length > 0) {
        newParams.append('domains', encodeSearchParamValueArray(domains));
      }
      return newParams;
    });
  };
  const handleMentionedUserChange = (enabled?: boolean) => {
    setSearchParams((prevParams) => {
      const newParams = new URLSearchParams(prevParams);
      newParams.delete('mentionedUser');
      if (enabled) {
        newParams.append('mentionedUser', 'true');
      }
      return newParams;
    });
  };
  const handleMentionedRoomChange = (enabled?: boolean) => {
    setSearchParams((prevParams) => {
      const newParams = new URLSearchParams(prevParams);
      newParams.delete('mentionedRoom');
      if (enabled) {
        newParams.append('mentionedRoom', 'true');
      }
      return newParams;
    });
  };
  const handleHasTypesChange = (hasTypes?: string[]) => {
    setSearchParams((prevParams) => {
      const newParams = new URLSearchParams(prevParams);
      newParams.delete('has');
      if (hasTypes && hasTypes.length > 0) {
        newParams.append('has', encodeSearchParamValueArray(hasTypes));
      }
      return newParams;
    });
  };
  const handleAfterDateTimeChange = (value?: string) => {
    setSearchParams((prevParams) => {
      const newParams = new URLSearchParams(prevParams);
      newParams.delete('afterTs');
      if (value) {
        const parsed = new Date(value).getTime();
        if (!Number.isNaN(parsed)) {
          newParams.append('afterTs', String(parsed));
        }
      }
      return newParams;
    });
  };
  const handleBeforeDateTimeChange = (value?: string) => {
    setSearchParams((prevParams) => {
      const newParams = new URLSearchParams(prevParams);
      newParams.delete('beforeTs');
      if (value) {
        const parsed = new Date(value).getTime();
        if (!Number.isNaN(parsed)) {
          newParams.append('beforeTs', String(parsed));
        }
      }
      return newParams;
    });
  };

  const handleSearchModeChange = (mode: SearchMode) => {
    setSearchMode(mode);
    setSearchParams((prevParams) => {
      const newParams = new URLSearchParams(prevParams);
      newParams.delete('mode');
      newParams.delete('rooms');
      newParams.append('mode', mode);
      return newParams;
    });
  };

  const lastVItem = vItems[vItems.length - 1];
  const lastVItemIndex: number | undefined = lastVItem?.index;
  const lastGroupIndex = groups.length - 1;
  useEffect(() => {
    if (
      lastGroupIndex > -1 &&
      lastGroupIndex === lastVItemIndex &&
      // Not while the pages are read again: the next page would cancel that.
      !isFetching &&
      hasNextPage
    ) {
      fetchNextPage();
    }
  }, [lastVItemIndex, lastGroupIndex, fetchNextPage, isFetching, hasNextPage]);

  useEffect(() => {
    encryptedRefreshRetryKeyRef.current = undefined;
  }, [encryptedSearchRetryKey]);

  // A search the index could not answer, as while it opened, is asked again
  // by itself once the index is ready.
  const indexReady = indexState !== undefined && !indexState.unavailable;
  const wasIndexReady = useRef(indexReady);
  useEffect(() => {
    const before = wasIndexReady.current;
    wasIndexReady.current = indexReady;
    if (!indexReady || before || searchMode !== 'encrypted' || status !== 'error') return;
    refetch();
  }, [indexReady, searchMode, status, refetch]);

  // Read while Dirac still fetched the history of a room searched: read
  // again once it is done. What was shown stays until the new page is in.
  useEffect(() => {
    if (!dataFilling || filling || isFetching) return;
    refetch();
  }, [dataFilling, filling, isFetching, refetch, dataUpdatedAt]);

  // Read before Dirac started to fetch the history of a room searched, as
  // when the room was picked after the search: read again, so that the
  // answer says it is not final and fills in as the history comes.
  useEffect(() => {
    if (!filling || dataFilling || isFetching || status !== 'success') return;
    refetch();
  }, [filling, dataFilling, isFetching, status, refetch, dataUpdatedAt]);

  // Nothing found yet while history comes in: asked again as the rooms
  // searched gain messages, a few seconds apart.
  const searchedMessages =
    searchMode === 'encrypted' && filling
      ? (indexState?.rooms ?? [])
          .filter(({ roomId }) => msgSearchParams.rooms.includes(roomId))
          .reduce((sum, room) => sum + room.messages, 0)
      : 0;
  const emptyWhileFilling = dataFilling && filling && groups.length === 0 && status === 'success';
  useEffect(() => {
    if (!emptyWhileFilling) return undefined;
    const timer = setTimeout(() => refetch(), FILLING_RECHECK_MS);
    return () => clearTimeout(timer);
  }, [emptyWhileFilling, searchedMessages, refetch]);

  // An encrypted search that found nothing is tried once more when the sync
  // comes up: the index may have been filled in the meantime.
  const syncing = useStreamValue('session', {}, account)?.sync === 'running';
  const wasSyncing = useRef(syncing);
  const retryWhenSynced = useCallback(() => {
    const searchActive = !!msgSearchParams.term || hasEncryptedFilters;
    const shouldRetry =
      searchMode === 'encrypted' &&
      searchActive &&
      status === 'success' &&
      groups.length === 0 &&
      error == null &&
      encryptedRefreshRetryKeyRef.current !== encryptedSearchRetryKey;

    if (!shouldRetry) return;

    encryptedRefreshRetryKeyRef.current = encryptedSearchRetryKey;
    refetch();
  }, [
    encryptedSearchRetryKey,
    error,
    groups.length,
    hasEncryptedFilters,
    msgSearchParams.term,
    refetch,
    searchMode,
    status,
  ]);
  useEffect(() => {
    const before = wasSyncing.current;
    wasSyncing.current = syncing;
    if (syncing && !before) retryWhenSynced();
  }, [syncing, retryWhenSynced]);

  const autoFocusSearchInput = shouldAutoFocusSearch({
    term: searchPathSearchParams.term,
    hasFilters: (routeSearchMode ?? searchMode) === 'encrypted' && hasEncryptedFilters,
    restored: !!restored,
    cursor,
  });

  return (
    <Box direction="Column" gap="700">
      {settingsOpen && (
        <SettingsModal requestClose={() => setSettingsOpen(false)}>
          <Settings
            initialPage={SettingsPages.SearchPage}
            requestClose={() => setSettingsOpen(false)}
          />
        </SettingsModal>
      )}
      <ScrollTopContainer scrollRef={scrollRef} anchorRef={scrollTopAnchorRef}>
        <IconButton
          onClick={() => virtualizer.scrollToOffset(0)}
          variant="SurfaceVariant"
          radii="Pill"
          outlined
          size="300"
          aria-label="Scroll to Top"
        >
          <Icon src={Icons.ChevronTop} size="300" />
        </IconButton>
      </ScrollTopContainer>
      <Box ref={scrollTopAnchorRef} direction="Column" gap="300">
        {/* Beside a room searching that room alone, the room's own kind picked the search. */}
        {!(column && msgSearchParams.rooms?.length === 1) && (
          <SearchModeTabs
            value={searchMode}
            onChange={handleSearchModeChange}
            encryptedUnavailable={searchMode === 'encrypted' && !!encryptedSearchUnavailableReason}
          />
        )}
        {showSearch && !noRoomsInScope && !column && (
          <>
            <SearchInput
              active={!!msgSearchParams.term}
              loading={status === 'pending'}
              value={msgSearchParams.term}
              autoFocus={autoFocusSearchInput}
              searchInputRef={searchInputRef}
              onSearch={handleSearch}
              onReset={handleSearchClear}
            />
            <SearchFilters
              defaultRoomsFilterName={defaultRoomsFilterName}
              allowGlobal={allowGlobal}
              roomList={roomList}
              selectedRooms={searchParamRooms}
              onSelectedRoomsChange={handleSelectedRoomsChange}
              global={isGlobal}
              onGlobalChange={handleGlobalChange}
              order={msgSearchParams.order}
              onOrderChange={handleOrderChange}
              allowOldest={searchMode === 'encrypted'}
              encryptedFilters={searchMode === 'encrypted'}
              selectedSenders={searchMode === 'encrypted' ? searchParamsSenders : undefined}
              onSelectedSendersChange={handleSelectedSendersChange}
              selectedMentionedUserIds={
                searchMode === 'encrypted' ? searchParamsMentions : undefined
              }
              onSelectedMentionedUserIdsChange={handleSelectedMentionsChange}
              selectedDomains={searchMode === 'encrypted' ? searchParamsDomains : undefined}
              onSelectedDomainsChange={handleSelectedDomainsChange}
              reactionFilters={searchMode === 'encrypted' ? searchParamsReactions : undefined}
              onReactionFiltersChange={handleReactionFiltersChange}
              mentionedUser={msgSearchParams.mentionedUser}
              onMentionedUserChange={handleMentionedUserChange}
              mentionedRoom={msgSearchParams.mentionedRoom}
              onMentionedRoomChange={handleMentionedRoomChange}
              selectedHasTypes={searchMode === 'encrypted' ? searchParamsHasTypes : undefined}
              onSelectedHasTypesChange={handleHasTypesChange}
              afterDateTime={searchMode === 'encrypted' ? afterDateTime : undefined}
              onAfterDateTimeChange={handleAfterDateTimeChange}
              beforeDateTime={searchMode === 'encrypted' ? beforeDateTime : undefined}
              onBeforeDateTimeChange={handleBeforeDateTimeChange}
            />
          </>
        )}
        {column && (
          <Box alignItems="Center" gap="200">
            <Button
              size="300"
              radii="300"
              variant="Secondary"
              fill="Soft"
              before={<Icon size="100" src={Icons.Filter} />}
              onClick={() => setFiltersOpen(true)}
            >
              <Text size="B300">Filters</Text>
            </Button>
            <Box grow="Yes" />
            <IconButton
              size="300"
              radii="300"
              variant="SurfaceVariant"
              aria-label="Open the full search"
              onClick={column.onFullPage}
            >
              <Icon size="100" src={Icons.External} />
            </IconButton>
            <IconButton
              size="300"
              radii="300"
              variant="SurfaceVariant"
              aria-label="Close the search"
              onClick={column.onClose}
            >
              <Icon size="100" src={Icons.Cross} />
            </IconButton>
          </Box>
        )}
        {column && (
          <DrawerOrModal
            open={filtersOpen}
            requestClose={() => setFiltersOpen(false)}
            scope="search-filters"
            label="Search filters"
            modalSize="500"
            modalFlexHeight
          >
            <Box direction="Column" gap="300" style={{ padding: config.space.S400 }}>
              <Text size="H4">Search filters</Text>
              <SearchFilters
                defaultRoomsFilterName={defaultRoomsFilterName}
                allowGlobal={allowGlobal}
                roomList={roomList}
                selectedRooms={searchParamRooms}
                onSelectedRoomsChange={handleSelectedRoomsChange}
                global={isGlobal}
                onGlobalChange={handleGlobalChange}
                order={msgSearchParams.order}
                onOrderChange={handleOrderChange}
                allowOldest={searchMode === 'encrypted'}
                encryptedFilters={searchMode === 'encrypted'}
                selectedSenders={searchMode === 'encrypted' ? searchParamsSenders : undefined}
                onSelectedSendersChange={handleSelectedSendersChange}
                selectedMentionedUserIds={
                  searchMode === 'encrypted' ? searchParamsMentions : undefined
                }
                onSelectedMentionedUserIdsChange={handleSelectedMentionsChange}
                selectedDomains={searchMode === 'encrypted' ? searchParamsDomains : undefined}
                onSelectedDomainsChange={handleSelectedDomainsChange}
                reactionFilters={searchMode === 'encrypted' ? searchParamsReactions : undefined}
                onReactionFiltersChange={handleReactionFiltersChange}
                mentionedUser={msgSearchParams.mentionedUser}
                onMentionedUserChange={handleMentionedUserChange}
                mentionedRoom={msgSearchParams.mentionedRoom}
                onMentionedRoomChange={handleMentionedRoomChange}
                selectedHasTypes={searchMode === 'encrypted' ? searchParamsHasTypes : undefined}
                onSelectedHasTypesChange={handleHasTypesChange}
                afterDateTime={searchMode === 'encrypted' ? afterDateTime : undefined}
                onAfterDateTimeChange={handleAfterDateTimeChange}
                beforeDateTime={searchMode === 'encrypted' ? beforeDateTime : undefined}
                onBeforeDateTimeChange={handleBeforeDateTimeChange}
              />
              <Box justifyContent="End">
                <Button size="300" radii="300" onClick={() => setFiltersOpen(false)}>
                  <Text size="B300">Done</Text>
                </Button>
              </Box>
            </Box>
          </DrawerOrModal>
        )}
      </Box>

      {searchMode === 'encrypted' && encryptedSearchDisabled && (
        <Box
          className={ContainerColor({ variant: 'Warning' })}
          style={{ padding: config.space.S400, borderRadius: config.radii.R400 }}
          direction="Column"
          gap="300"
        >
          <Box alignItems="Center" gap="200">
            <Icon size="200" src={Icons.Info} />
            <Text size="T300">{ENCRYPTED_SEARCH_DISABLED_REASON}</Text>
          </Box>
          <Box gap="200" wrap="Wrap" justifyContent="Center">
            <Button
              size="300"
              variant="Secondary"
              fill="Soft"
              radii="300"
              onClick={() => setSettingsOpen(true)}
            >
              <Text size="T200">Open Search Settings</Text>
            </Button>
            {singleEncryptedScopeRoomId && (
              <Button
                size="300"
                variant="Secondary"
                fill="Soft"
                radii="300"
                onClick={() =>
                  openRoomSettings(
                    singleEncryptedScopeRoomId,
                    undefined,
                    RoomSettingsPage.SearchIndexPage
                  )
                }
              >
                <Text size="T200">Open Room Index Settings</Text>
              </Button>
            )}
          </Box>
        </Box>
      )}

      {searchMode === 'encrypted' && encryptedSearchUnavailableReason && (
        <Box
          className={ContainerColor({ variant: 'Warning' })}
          style={{ padding: config.space.S400, borderRadius: config.radii.R400 }}
          direction="Column"
          gap="300"
        >
          <Box alignItems="Center" gap="200">
            <Icon size="200" src={Icons.Warning} />
            <Text size="T300">{encryptedSearchUnavailableReason}</Text>
          </Box>
          <Box gap="200" wrap="Wrap" justifyContent="Center">
            <Button
              size="300"
              variant="Secondary"
              fill="Soft"
              radii="300"
              onClick={() => setSettingsOpen(true)}
            >
              <Text size="T200">Open Search Settings</Text>
            </Button>
            {singleEncryptedScopeRoomId && (
              <Button
                size="300"
                variant="Secondary"
                fill="Soft"
                radii="300"
                onClick={() =>
                  openRoomSettings(
                    singleEncryptedScopeRoomId,
                    undefined,
                    RoomSettingsPage.SearchIndexPage
                  )
                }
              >
                <Text size="T200">Open Room Index Settings</Text>
              </Button>
            )}
          </Box>
        </Box>
      )}

      {encryptedSearchStarting && !encryptedSearchDisabled && (
        <Box alignItems="Center" gap="200">
          <Spinner size="200" variant="Secondary" />
          <Text size="T300">Waiting for the search index…</Text>
        </Box>
      )}

      {showSearch && noRoomsInScope && (
        <Box
          className={ContainerColor({ variant: 'Warning' })}
          style={{ padding: config.space.S300, borderRadius: config.radii.R400 }}
          alignItems="Center"
          gap="200"
        >
          <Icon size="200" src={Icons.Info} />
          <Text>
            {searchMode === 'encrypted'
              ? 'No encrypted channels are available in this search scope.'
              : 'No unencrypted channels are available in this search scope.'}
          </Text>
        </Box>
      )}

      {searchMode === 'encrypted' &&
        showSearch &&
        (msgSearchParams.term || hasEncryptedFilters) &&
        !noRoomsInScope && (
          <Box
            className={ContainerColor({ variant: 'Warning' })}
            style={{ padding: config.space.S300, borderRadius: config.radii.R400 }}
            alignItems="Center"
            gap="200"
            justifyContent="SpaceBetween"
          >
            <Box alignItems="Center" gap="200">
              <Icon size="200" src={Icons.Info} />
              <Text size="T300">
                Encrypted search only includes messages this device has already indexed.
              </Text>
            </Box>
            {singleEncryptedScopeRoomId && (
              <Button
                size="300"
                variant="Secondary"
                fill="Soft"
                radii="300"
                onClick={() =>
                  openRoomSettings(
                    singleEncryptedScopeRoomId,
                    undefined,
                    RoomSettingsPage.SearchIndexPage
                  )
                }
              >
                <Text size="T200">Manage Room Indexing</Text>
              </Button>
            )}
          </Box>
        )}

      {showSearch &&
        !column &&
        !noRoomsInScope &&
        !msgSearchParams.term &&
        !hasEncryptedFilters &&
        status === 'pending' && (
          <PageHeroEmpty>
            <PageHeroSection>
              <PageHero
                icon={<Icon size="600" src={Icons.MessageSearch} />}
                title="Search Messages"
                subTitle="Find helpful messages in your community by searching with related keywords."
              />
            </PageHeroSection>
          </PageHeroEmpty>
        )}

      {showSearch && !noRoomsInScope && (msgSearchParams.term || hasEncryptedFilters) && (
        <Box direction="Column" gap="200">
          <Box alignItems="Center" justifyContent="SpaceBetween" gap="300" wrap="Wrap">
            <Box direction="Column" gap="100">
              <Text size="H5">
                {msgSearchParams.term ? `Results for "${msgSearchParams.term}"` : 'Results'}
              </Text>
              {showCount && (shownRows > 0 || !moreCanLoad) && (
                <Text size="T200" priority="300" data-testid="search-result-count">
                  {resultCountText(shownRows, moreCanLoad)}
                </Text>
              )}
            </Box>
            {searchMode === 'encrypted' && (
              <Box alignItems="Center" gap="200">
                <Text size="T200">Show total count</Text>
                <Switch variant="Primary" value={showResultCount} onChange={setShowResultCount} />
              </Box>
            )}
          </Box>
          <Line size="300" variant="Surface" />
        </Box>
      )}

      {showSearch &&
        !noRoomsInScope &&
        (msgSearchParams.term || hasEncryptedFilters) &&
        groups.length === 0 &&
        status === 'success' && (
          <Box
            className={ContainerColor({ variant: 'Warning' })}
            style={{ padding: config.space.S300, borderRadius: config.radii.R400 }}
            alignItems="Center"
            gap="200"
          >
            <Icon size="200" src={Icons.Info} />
            <Text data-testid="search-no-results">
              {noResultsText(roomsWithheld, dataFilling, msgSearchParams.term)}
            </Text>
          </Box>
        )}

      {showSearch &&
        !noRoomsInScope &&
        (((msgSearchParams.term || hasEncryptedFilters) && status === 'pending') ||
          (groups.length > 0 && vItems.length === 0)) && (
          <Box direction="Column" gap="100">
            {[...Array(8).keys()].map((key) => (
              <SequenceCard variant="SurfaceVariant" key={key} style={{ minHeight: toRem(80) }} />
            ))}
          </Box>
        )}

      {showSearch && !noRoomsInScope && vItems.length > 0 && (
        <Box direction="Column" gap="300">
          <div
            style={{
              position: 'relative',
              height: virtualizer.getTotalSize(),
            }}
          >
            {vItems.map((vItem) => {
              const group = groups[vItem.index];
              if (!group) return null;
              const groupRoom = roomStore.get(group.roomId);
              if (!groupRoom) return null;
              const firstEventId = group.items[0]?.event.event_id ?? 'empty';
              const lastEventId = group.items[group.items.length - 1]?.event.event_id ?? 'empty';
              const groupKey = `${group.roomId}:${firstEventId}:${lastEventId}:${group.items.length}`;

              return (
                <VirtualTile
                  virtualItem={vItem}
                  style={{ paddingBottom: config.space.S500 }}
                  ref={virtualizer.measureElement}
                  key={groupKey}
                >
                  <SearchResultGroup
                    room={groupRoom}
                    direct={mDirects.has(groupRoom.roomId)}
                    highlights={highlights}
                    searchTerm={msgSearchParams.term}
                    debugFilter={debugFilter}
                    items={group.items}
                    onOpen={(roomId, eventId, threadRootId) => {
                      notePlace(eventId);
                      // Back from the result comes to it.
                      writeCursor(eventId);
                      navigateRoom(
                        roomId,
                        eventId,
                        undefined,
                        threadRootId,
                        column
                          ? {
                              search: sideSearchCarried(location.search),
                            }
                          : undefined
                      );
                    }}
                    showReplyContext
                    legacyUsernameColor={mDirects.has(groupRoom.roomId)}
                    hour24Clock={hour24Clock}
                    dateFormatString={dateFormatString}
                  />
                </VirtualTile>
              );
            })}
          </div>
          {isFetchingNextPage && (
            <Box justifyContent="Center" alignItems="Center">
              <Spinner size="600" variant="Secondary" />
            </Box>
          )}
        </Box>
      )}

      {showSearch && !noRoomsInScope && error && (
        <Box
          className={ContainerColor({ variant: 'Critical' })}
          style={{
            padding: config.space.S300,
            borderRadius: config.radii.R400,
          }}
          direction="Column"
          gap="200"
        >
          <Text size="L400">{error.name}</Text>
          <Text size="T300">{error.message}</Text>
        </Box>
      )}
    </Box>
  );
}
