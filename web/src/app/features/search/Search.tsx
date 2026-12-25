import {
  Avatar,
  Box,
  config,
  Icon,
  Icons,
  Input,
  Line,
  MenuItem,
  Modal,
  Overlay,
  Scroll,
  Spinner,
  Text,
  toRem,
} from 'folds';
import React, {
  ChangeEventHandler,
  KeyboardEventHandler,
  MouseEventHandler,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { isKeyHotkey } from 'is-hotkey';
import { useAtom, useAtomValue } from 'jotai';
import { OverlayCenter } from '../../components/OverlayCenter';
import { DialogTrap } from '../../components/DialogTrap';
import { normalize } from '../../utils/AsyncSearch';
import { guessBestParent } from '../../utils/bestParent';
import {
  useAccount,
  useHeldStreamItems,
  useReplica,
  useSignIn,
  useStreamItems,
  useStreamStatus,
} from '../../../backend/hooks';
import { ValueStore } from '../../../backend/replica';
import { RoomDetails, RoomSummary } from '../../../backend/protocol.gen';
import { useMediaUrl } from '../../hooks/useMediaClient';
import {
  Rooms as RoomSummaries,
  allParents,
  byActivity,
  roomAvatarMxc,
  roomToParentsOf,
  roomToUnreadOf,
} from '../../state/rooms';
import { atomsOwnerKey, boundAtomsOwnerAtom } from '../../state/hooks/useBindAtoms';
import { mDirectAtom } from '../../state/mDirectList';
import { allRoomsAtom } from '../../state/room-list/roomList';
import {
  SearchItemStrGetter,
  useAsyncSearch,
  UseAsyncSearchOptions,
} from '../../hooks/useAsyncSearch';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { highlightText, makeHighlightRegex } from '../../plugins/react-custom-html-parser';
import { nameInitials } from '../../utils/common';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useListFocusIndex } from '../../hooks/useListFocusIndex';
import { getMxIdLocalPart, getMxIdServer } from '../../utils/matrix';
import { roomToParentsAtom } from '../../state/room/roomToParents';
import { roomToUnreadAtom } from '../../state/room/roomToUnread';
import { UnreadBadge, UnreadBadgeCenter, unreadWords } from '../../components/unread-badge';
import { searchModalAtom } from '../../state/searchModal';
import { useKeyDown } from '../../hooks/useKeyDown';
import { modKeyLabel } from '../../utils/modKey';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { FullScreenView } from '../../components/FullScreenView';
import { DialogErrorBoundary } from '../../components/error-boundary';
import { navigateAfterModalHistory, useModalHistoryClose } from '../../hooks/useModalHistoryClose';
import { shownHeight } from '../../styles/shownHeight';
import { belongsToComposing } from '../../utils/keyboard';

enum SearchRoomType {
  Rooms = '#',
  Spaces = '*',
  Directs = '@',
}

const getSearchPrefixToRoomType = (prefix: string): SearchRoomType | undefined => {
  if (prefix === '#') return SearchRoomType.Rooms;
  if (prefix === '*') return SearchRoomType.Spaces;
  if (prefix === '@') return SearchRoomType.Directs;
  return undefined;
};

const useTopActiveRooms = (
  searchRoomType: SearchRoomType | undefined,
  rooms: string[],
  directs: string[],
  spaces: string[],
  summaries: RoomSummaries
) =>
  useMemo(() => {
    if (searchRoomType === SearchRoomType.Spaces) {
      return spaces;
    }
    if (searchRoomType === SearchRoomType.Directs) {
      return [...directs].sort(byActivity(summaries)).slice(0, 20);
    }
    if (searchRoomType === SearchRoomType.Rooms) {
      return [...rooms].sort(byActivity(summaries)).slice(0, 20);
    }
    return [...rooms, ...directs].sort(byActivity(summaries)).slice(0, 20);
  }, [rooms, directs, spaces, searchRoomType, summaries]);

/**
 * The details of some rooms, kept current while they are listed: what the
 * guess of a room's space reads.
 */
const useRoomDetailsOf = (roomIds: string[]): Map<string, RoomDetails> => {
  const replica = useReplica();
  const account = useAccount();
  const signIn = useSignIn();
  const key = roomIds.join(' ');
  const stores = useMemo(
    () =>
      roomIds.map(
        (roomId) =>
          [
            roomId,
            replica.store(
              'room',
              { roomId },
              account,
              signIn
            ) as unknown as ValueStore<RoomDetails>,
          ] as const
      ),
    // The ids are compared by content: callers build the list inline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [replica, key, account, signIn]
  );
  useEffect(() => {
    stores.forEach(([, store]) => replica.retain(store));
    return () => stores.forEach(([, store]) => replica.release(store));
  }, [replica, stores]);
  const subscribe = useCallback(
    (listener: () => void) => {
      const stops = stores.map(([, store]) => store.subscribe(listener));
      return () => stops.forEach((stop) => stop());
    },
    [stores]
  );
  const get = useMemo(() => {
    let values: (RoomDetails | undefined)[] = [];
    let last = new Map<string, RoomDetails>();
    return () => {
      const now = stores.map(([, store]) => store.get());
      if (now.length === values.length && now.every((value, index) => value === values[index])) {
        return last;
      }
      values = now;
      last = new Map();
      now.forEach((value, index) => {
        if (value) last.set(stores[index][0], value);
      });
      return last;
    };
  }, [stores]);
  return useSyncExternalStore(subscribe, get);
};

/**
 * The parent a room is listed under: the only one, else the one that shares
 * the most prominent people with it. None when no space shares anyone.
 */
const bestParent = (
  details: Map<string, RoomDetails>,
  roomId: string,
  parents: string[]
): string | undefined => guessBestParent(roomId, parents, (id) => details.get(id));

const useSearchTargetRooms = (
  searchRoomType: SearchRoomType | undefined,
  rooms: string[],
  directs: string[],
  spaces: string[]
) =>
  useMemo(() => {
    if (searchRoomType === undefined) {
      return [...rooms, ...directs, ...spaces];
    }
    if (searchRoomType === SearchRoomType.Rooms) return rooms;
    if (searchRoomType === SearchRoomType.Spaces) return spaces;
    if (searchRoomType === SearchRoomType.Directs) return directs;

    return [];
  }, [rooms, spaces, directs, searchRoomType]);

const useFilteredRoomIds = (roomIds: string[], filterRoom?: (roomId: string) => boolean) =>
  useMemo(() => (filterRoom ? roomIds.filter(filterRoom) : roomIds), [roomIds, filterRoom]);

const NO_ROOMS: string[] = [];

/**
 * The lists a search reads, for the account it shows: the client's own
 * (bound to the open account), or for another signed-in account the same
 * lists made from what it keeps for the rail (its rooms and spaces).
 */
const useRoomLists = (summaries: readonly RoomSummary[]) => {
  const account = useAccount();
  const signIn = useSignIn();
  const own = useAtomValue(boundAtomsOwnerAtom) === atomsOwnerKey(account, signIn);
  const boundParents = useAtomValue(roomToParentsAtom);
  const boundDirects = useAtomValue(mDirectAtom);
  const boundJoined = useAtomValue(allRoomsAtom);
  const boundUnread = useAtomValue(roomToUnreadAtom);
  // Another account's spaces, as the rail holds them: nothing is opened here.
  const spaces = useHeldStreamItems('spaces', {}, account, !own);
  const other = useMemo(() => {
    if (own) return undefined;
    const roomToParents = roomToParentsOf(spaces);
    return {
      roomToParents,
      mDirects: new Set(summaries.filter((room) => room.isDirect).map((room) => room.roomId)),
      joined: summaries.filter((room) => room.membership === 'joined').map((room) => room.roomId),
      roomToUnread: roomToUnreadOf(summaries, roomToParents),
    };
  }, [own, spaces, summaries]);
  return {
    own,
    roomToParents: other?.roomToParents ?? boundParents,
    mDirects: other?.mDirects ?? boundDirects,
    joined: other?.joined ?? boundJoined,
    roomToUnread: other?.roomToUnread ?? boundUnread,
  };
};

const SEARCH_OPTIONS: UseAsyncSearchOptions = {
  matchOptions: {
    contain: true,
  },
  normalizeOptions: {
    ignoreWhitespace: false,
  },
};

type SearchContentProps = {
  requestClose: () => void;
  /**
   * When provided, picking a room invokes this instead of navigating to it
   * (used by the share-to flow). Returning leaves closing to `requestClose`.
   */
  onSelectRoom?: (roomId: string, isSpace: boolean) => void;
  /** Optional content rendered above the search input (e.g. a share preview). */
  header?: React.ReactNode;
  placeholder?: string;
  /** Limits which joined rooms are offered. Keep the function identity stable. */
  filterRoom?: (roomId: string) => boolean;
  /** Ref for the search input, e.g. so a container can set its initial focus. */
  inputRef?: React.RefObject<HTMLInputElement | null>;
};

/**
 * The room-search surface itself (input + result list), presentation-agnostic:
 * the quick-search modal (`Search`) and the mobile full-screen share picker
 * (`SharePicker`) wrap it in their own containers. Expects a flex column
 * parent — the results box grows to fill it.
 */
export function SearchContent({
  requestClose,
  onSelectRoom,
  header,
  placeholder,
  filterRoom,
  inputRef,
}: SearchContentProps) {
  const account = useAccount();
  const roomSummaries = useStreamItems('rooms', {}, account);
  // Nothing yet of an account whose rooms are still on their way: a
  // placeholder, not "no rooms".
  const roomsLoading =
    useStreamStatus('rooms', {}, account) === 'loading' && roomSummaries.length === 0;
  const summaries = useMemo<RoomSummaries>(() => {
    const byId = new Map(roomSummaries.map((room) => [room.roomId, room]));
    return { get: (roomId) => byId.get(roomId), all: () => roomSummaries };
  }, [roomSummaries]);
  const mediaUrl = useMediaUrl();
  const scrollRef = useRef<HTMLDivElement>(null);
  const { navigateRoom, navigateSpace } = useRoomNavigate();

  const [input, setInput] = useState('');
  const searchRoomType = getSearchPrefixToRoomType(input[0]);
  const query = searchRoomType ? input.slice(1) : input;

  const getRoom = useCallback((roomId: string) => summaries.get(roomId), [summaries]);

  const { roomToParents, mDirects, joined, roomToUnread, own } = useRoomLists(roomSummaries);
  // The joined rooms sorted into spaces, direct chats and the other rooms.
  const [allRooms, allSpaces, allDirects] = useMemo(() => {
    const roomIds: string[] = [];
    const spaceIds: string[] = [];
    const directIds: string[] = [];
    joined.forEach((roomId) => {
      if (summaries.get(roomId)?.isSpace) spaceIds.push(roomId);
      else if (mDirects.has(roomId)) directIds.push(roomId);
      else roomIds.push(roomId);
    });
    return [roomIds, spaceIds, directIds];
  }, [joined, mDirects, summaries]);
  const orphanSpaces = useMemo(
    () => allSpaces.filter((roomId) => !roomToParents.has(roomId)),
    [allSpaces, roomToParents]
  );
  const rooms = useFilteredRoomIds(allRooms, filterRoom);
  const spaces = useFilteredRoomIds(allSpaces, filterRoom);
  const directs = useFilteredRoomIds(allDirects, filterRoom);

  const topActiveRooms = useTopActiveRooms(searchRoomType, rooms, directs, spaces, summaries);
  const targetRooms = useSearchTargetRooms(searchRoomType, rooms, directs, spaces);

  const getTargetStr: SearchItemStrGetter<string> = useCallback(
    (roomId: string) => {
      const roomName = getRoom(roomId)?.name ?? roomId;
      if (mDirects.has(roomId)) {
        const targetUserId = getRoom(roomId)?.dmPartner ?? account;
        const targetUsername = targetUserId && getMxIdLocalPart(targetUserId);
        if (targetUsername) return [roomName, targetUsername];
      }
      return roomName;
    },
    [account, getRoom, mDirects]
  );

  // The kind of room a prefix names is the user's choice: a result of
  // another kind is never offered.
  const [result, search, resetSearch] = useAsyncSearch(
    targetRooms,
    getTargetStr,
    SEARCH_OPTIONS,
    searchRoomType
  );
  useEffect(() => {
    if (query === '') resetSearch();
    else search(query);
  }, [query, search, resetSearch]);
  // Only a result for what is typed now, in the list it names, is offered:
  // never the default list under a query.
  const current =
    result !== undefined && result.query === normalize(query, SEARCH_OPTIONS.normalizeOptions);
  let roomsToRender = topActiveRooms;
  if (query !== '') roomsToRender = current ? result.items : [];
  const listFocus = useListFocusIndex(roomsToRender.length, 0);
  // A room listed under one of several spaces needs its details and theirs.
  const guessed = useMemo(() => {
    const ids = new Set<string>();
    roomsToRender.forEach((roomId) => {
      const ancestors = allParents(roomToParents, roomId);
      const orphans = orphanSpaces.filter((o) => ancestors.has(o));
      const exact = Array.from(roomToParents.get(roomId) ?? []);
      if (orphans.length > 1 || exact.length > 1) {
        ids.add(roomId);
        orphans.forEach((id) => ids.add(id));
        exact.forEach((id) => ids.add(id));
      }
    });
    return Array.from(ids).sort();
  }, [roomsToRender, roomToParents, orphanSpaces]);
  // Another account's rooms are listed from what it keeps for the rail:
  // nothing more is opened for it.
  const parentDetails = useRoomDetailsOf(own ? guessed : NO_ROOMS);

  const queryHighlighRegex = result?.query
    ? makeHighlightRegex(result.query.split(' '))
    : undefined;

  const openRoomId = (roomId: string, isSpace: boolean) => {
    if (onSelectRoom) {
      // The caller owns closing — it may reject the pick (e.g. a space) and
      // keep the picker open.
      onSelectRoom(roomId, isSpace);
      return;
    }
    navigateAfterModalHistory(() => {
      if (isSpace) navigateSpace(roomId);
      else navigateRoom(roomId);
      requestClose();
    });
  };

  // Enter pressed while the search for these words runs is for its first result.
  const enterWaits = useRef(false);
  useEffect(() => {
    if (!enterWaits.current || !current) return;
    enterWaits.current = false;
    const [first] = roomsToRender;
    if (first) openRoomId(first, spaces.includes(first));
  });

  const handleInputChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    enterWaits.current = false;
    listFocus.reset();

    setInput(evt.currentTarget.value.trim());
  };

  const handleInputKeyDown: KeyboardEventHandler<HTMLInputElement> = (evt) => {
    // These keys belong to an input method while it composes.
    if (belongsToComposing(evt.nativeEvent)) return;
    const roomId = roomsToRender[listFocus.index];
    if (isKeyHotkey('enter', evt)) {
      // The focus goes back to the message box at once: this Enter is not for it.
      evt.preventDefault();
      if (roomId && evt.currentTarget.value.trim() === input) {
        openRoomId(roomId, spaces.includes(roomId));
      } else if (query !== '' && !current) {
        enterWaits.current = true;
      }
      return;
    }
    if (isKeyHotkey('arrowdown', evt)) {
      evt.preventDefault();
      enterWaits.current = false;
      listFocus.next();
      return;
    }
    if (isKeyHotkey('arrowup', evt)) {
      evt.preventDefault();
      enterWaits.current = false;
      listFocus.previous();
    }
  };

  const handleRoomClick: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const target = evt.currentTarget;
    const roomId = target.getAttribute('data-room-id');
    const isSpace = target.getAttribute('data-space') === 'true';
    if (!roomId) return;
    openRoomId(roomId, isSpace);
  };

  useEffect(() => {
    const scrollView = scrollRef.current;
    const focusedItem = scrollView?.querySelector(`[data-focus-index="${listFocus.index}"]`);

    if (focusedItem && scrollView) {
      focusedItem.scrollIntoView({
        block: 'center',
      });
    }
  }, [listFocus.index]);

  return (
    <>
      {header && (
        <Box shrink="No" direction="Column">
          {header}
          <Line size="300" />
        </Box>
      )}
      <Box shrink="No" style={{ padding: config.space.S400, paddingBottom: 0 }} direction="Column">
        <Input
          ref={inputRef}
          size="500"
          variant="Background"
          radii="400"
          outlined
          placeholder={placeholder ?? 'Search in Room, DM, and Space names'}
          before={<Icon size="200" src={Icons.Search} />}
          onChange={handleInputChange}
          onKeyDown={handleInputKeyDown}
        />
      </Box>
      <Box grow="Yes">
        {roomsToRender.length === 0 && roomsLoading && (
          <Box
            style={{ paddingTop: config.space.S700 }}
            grow="Yes"
            justifyContent="Center"
            aria-busy
            data-testid="search-rooms-loading"
          >
            <Spinner size="400" variant="Secondary" />
          </Box>
        )}
        {/* Nothing is said while the search for what is typed is still running. */}
        {roomsToRender.length === 0 && !roomsLoading && (query === '' || current) && (
          <Box
            style={{ paddingTop: config.space.S700 }}
            grow="Yes"
            alignItems="Center"
            justifyContent="Center"
            direction="Column"
            gap="100"
          >
            <Text size="H6" align="Center">
              {result ? 'No Rooms Found' : 'No Rooms Yet'}
            </Text>
            <Text size="T200" align="Center">
              {result
                ? `No rooms matched "${result.query}".`
                : 'You do not have any rooms to show yet.'}
            </Text>
          </Box>
        )}
        {roomsToRender.length > 0 && (
          <Scroll ref={scrollRef} size="300" hideTrack>
            <div style={{ padding: config.space.S400, paddingRight: config.space.S200 }}>
              {roomsToRender.map((roomId, index) => {
                const room = getRoom(roomId);
                if (!room) return null;

                const dm = mDirects.has(roomId);
                const dmUserId = dm && (room.dmPartner ?? account);
                const dmUsername = dmUserId && getMxIdLocalPart(dmUserId);
                const dmUserServer = dmUserId && getMxIdServer(dmUserId);

                const ancestors = allParents(roomToParents, roomId);
                const perfectOrphanParent = bestParent(
                  parentDetails,
                  roomId,
                  orphanSpaces.filter((o) => ancestors.has(o))
                );

                const exactParents = roomToParents.get(roomId);
                const perfectParent =
                  exactParents && bestParent(parentDetails, roomId, Array.from(exactParents));

                const unread = roomToUnread.get(roomId);

                return (
                  <MenuItem
                    key={roomId}
                    as="button"
                    data-focus-index={index}
                    data-room-id={roomId}
                    data-space={room.isSpace}
                    onClick={handleRoomClick}
                    variant={listFocus.index === index ? 'Primary' : 'Surface'}
                    aria-pressed={listFocus.index === index}
                    radii="400"
                    after={
                      <Box gap="100">
                        {dmUserServer && (
                          <Text size="T200" priority="300" truncate>
                            <b>{dmUserServer}</b>
                          </Text>
                        )}
                        {!dm && perfectOrphanParent && (
                          <Text size="T200" priority="300" truncate>
                            <b>{getRoom(perfectOrphanParent)?.name ?? perfectOrphanParent}</b>
                          </Text>
                        )}
                        {unread && (
                          <UnreadBadgeCenter>
                            <UnreadBadge
                              highlight={unread.highlight > 0}
                              count={unread.total}
                              label={unreadWords(unread)}
                            />
                          </UnreadBadgeCenter>
                        )}
                      </Box>
                    }
                    before={
                      <Avatar size="200" radii={dm ? '400' : '300'}>
                        {dm || room.isSpace ? (
                          <RoomAvatar
                            roomId={room.roomId}
                            src={mediaUrl(roomAvatarMxc(room, dm), 32)}
                            alt={room.name}
                            renderFallback={() => (
                              <Text as="span" size="H6">
                                {nameInitials(room.name)}
                              </Text>
                            )}
                          />
                        ) : (
                          <RoomIcon size="100" joinRule={room.joinRule} roomType={room.roomType} />
                        )}
                      </Avatar>
                    }
                  >
                    <Box grow="Yes" alignItems="Center" gap="100">
                      <Text size="T400" truncate>
                        {queryHighlighRegex
                          ? highlightText(queryHighlighRegex, [room.name])
                          : room.name}
                      </Text>
                      {dmUsername && (
                        <Text as="span" size="T200" priority="300" truncate>
                          @
                          {queryHighlighRegex
                            ? highlightText(queryHighlighRegex, [dmUsername])
                            : dmUsername}
                        </Text>
                      )}
                      {!dm && perfectParent && perfectParent !== perfectOrphanParent && (
                        <Text size="T200" priority="300" truncate>
                          — {getRoom(perfectParent)?.name ?? perfectParent}
                        </Text>
                      )}
                    </Box>
                  </MenuItem>
                );
              })}
            </div>
          </Scroll>
        )}
      </Box>
    </>
  );
}

type SearchProps = {
  requestClose: () => void;
  onSelectRoom?: (roomId: string, isSpace: boolean) => void;
  header?: React.ReactNode;
  placeholder?: string;
  filterRoom?: (roomId: string) => boolean;
  /** Replaces the desktop footer hint about search prefixes and the hotkey. */
  footer?: React.ReactNode;
  /** The tallest the dialog grows, for a header that takes room of its own. */
  maxHeight?: number;
  /** False while Back must not close it (its caller is busy on its behalf). */
  history?: boolean;
};
export function Search({
  requestClose,
  onSelectRoom,
  header,
  placeholder,
  filterRoom,
  footer,
  maxHeight = 400,
  history = true,
}: SearchProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  useModalHistoryClose('find-rooms', requestClose, !mobile && history);

  if (mobile) {
    return (
      <FullScreenView title="Find Rooms" scope="find-rooms" requestClose={requestClose}>
        <SearchContent
          requestClose={requestClose}
          onSelectRoom={onSelectRoom}
          header={header}
          placeholder={placeholder}
          filterRoom={filterRoom}
          inputRef={inputRef}
        />
      </FullScreenView>
    );
  }

  return (
    <Overlay open>
      <OverlayCenter>
        <DialogTrap
          requestClose={requestClose}
          focusTrapOptions={{
            // On touch too: it is opened to type in, as with a tablet's keyboard.
            initialFocus: () => inputRef.current ?? false,
            allowOutsideClick: true,
            escapeDeactivates: (evt) => {
              evt.stopPropagation();
              return true;
            },
          }}
        >
          <Modal
            size="400"
            style={{
              maxHeight: `min(${toRem(maxHeight)}, ${shownHeight(90)})`,
              borderRadius: config.radii.R500,
            }}
          >
            <SearchContent
              requestClose={requestClose}
              onSelectRoom={onSelectRoom}
              header={header}
              placeholder={placeholder}
              filterRoom={filterRoom}
              inputRef={inputRef}
            />
            <Line size="300" />
            <Box shrink="No" justifyContent="Center" style={{ padding: config.space.S200 }}>
              <Text size="T200" priority="300">
                {footer ?? (
                  <>
                    Type <b>#</b> for rooms, <b>@</b> for DMs and <b>*</b> for spaces. Hotkey:{' '}
                    <b>{modKeyLabel()} + k</b>
                  </>
                )}
              </Text>
            </Box>
          </Modal>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}

export function SearchModalRenderer() {
  const [opened, setOpen] = useAtom(searchModalAtom);

  useKeyDown(
    window,
    useCallback(
      (event) => {
        if (isKeyHotkey('mod+k', event)) {
          event.preventDefault();
          if (opened) {
            setOpen(false);
            return;
          }

          const portalContainer = document.getElementById('portalContainer');
          if (portalContainer && portalContainer.children.length > 0) {
            return;
          }
          setOpen(true);
        }
      },
      [opened, setOpen]
    )
  );

  return (
    opened && (
      <DialogErrorBoundary label="Search" onClose={() => setOpen(false)}>
        <Search requestClose={() => setOpen(false)} />
      </DialogErrorBoundary>
    )
  );
}
