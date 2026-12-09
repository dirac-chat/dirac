import React, { RefObject, useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useLocation, useSearchParams } from 'react-router-dom';
import { Box, Button, Icon, IconButton, Icons, Spinner, Text, config } from 'folds';
import { useAccount, useStreamValue } from '../../../../backend/hooks';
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
  resultCountText,
  useMessageSearch,
} from '../../message-search/useMessageSearch';
import {
  stampKey,
  useEncryptedSearchAvailability,
  useSearchIndexState,
} from '../../message-search/searchIndex';
import { SearchResultGroup } from '../../message-search/SearchResultGroup';
import type { IgnoredUserListContent } from '../../../hooks/useIgnoredUsers';
import { mergeNewest, runsByRoom } from './mergeSearch';
import { sideSearchCarried } from './sideSearch';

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
  const stamp = stampKey(indexState);
  const encryptedOn = searchedEncrypted.length > 0 && (!!term || indexOnly) && !!stamp;
  const publicOn = publicRooms.length > 0 && !!term;

  const encrypted = useInfiniteQuery({
    enabled: encryptedOn,
    queryKey: [
      'side-search',
      account,
      'encrypted',
      stamp,
      term,
      searchedEncrypted,
      hasTypes,
      mentionedUser,
      ignoredSenders,
    ],
    queryFn: ({ pageParam, signal }) => searchEncrypted(pageParam, signal),
    initialPageParam: '',
    getNextPageParam: (lastPage) => lastPage.nextToken,
  });
  const homeserver = useInfiniteQuery({
    enabled: publicOn,
    queryKey: ['side-search', account, 'unencrypted', term, publicRooms, ignoredSenders],
    queryFn: ({ pageParam, signal }) => searchPublic(pageParam, signal),
    initialPageParam: '',
    getNextPageParam: (lastPage) => lastPage.nextToken,
  });
  const sides = [encrypted, homeserver];
  const on = [encryptedOn, publicOn];

  const merged = useMemo(
    () =>
      mergeNewest(
        sides.map((side, index) => ({
          groups: on[index] ? side.data?.pages.flatMap((page) => page.groups) ?? [] : [],
          // A side not loaded yet holds the list back until its first page.
          hasMore: on[index] && (side.data === undefined || !!side.hasNextPage),
        }))
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      encrypted.data,
      homeserver.data,
      encrypted.hasNextPage,
      homeserver.hasNextPage,
      encryptedOn,
      publicOn,
    ]
  );
  const highlights = useMemo(
    () =>
      Array.from(
        new Set(
          sides.flatMap((side, index) =>
            on[index] ? side.data?.pages.flatMap((page) => page.highlights) ?? [] : []
          )
        )
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [encrypted.data, homeserver.data, encryptedOn, publicOn]
  );
  const loading = sides.some((side, index) => on[index] && side.isFetching);
  const failed = sides.find((side, index) => on[index] && side.error)?.error;

  // The next page of the side that holds the list back, when the end of the
  // list is near (or the list is short).
  useEffect(() => {
    const scroller = scrollRef.current;
    if (merged.next === undefined || !scroller) return undefined;
    const side = sides[merged.next];
    const near = () => scroller.scrollTop + scroller.clientHeight > scroller.scrollHeight - 600;
    const load = () => {
      if (near() && side.data !== undefined && side.hasNextPage && !side.isFetchingNextPage) {
        side.fetchNextPage();
      }
    };
    load();
    scroller.addEventListener('scroll', load, { passive: true });
    return () => scroller.removeEventListener('scroll', load);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [merged, scrollRef]);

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
            onOpen={(roomId, eventId, threadRootId) =>
              navigateRoom(roomId, eventId, undefined, threadRootId, {
                search: sideSearchCarried(location.search),
              })
            }
            showReplyContext
            compactHeader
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
