import React, {
  ChangeEventHandler,
  KeyboardEventHandler,
  ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { isKeyHotkey } from 'is-hotkey';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  Avatar,
  Box,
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
  config,
  toRem,
} from 'folds';
import {
  useAccount,
  useHeldStreamItems,
  useSignIn,
  useStreamItems,
  useStreamStatus,
  useStreamValuesOfMany,
} from '../../../backend/hooks';
import type { RoomSummary } from '../../../backend/protocol.gen';
import { DialogTrap } from '../../components/DialogTrap';
import { FullScreenView } from '../../components/FullScreenView';
import { OverlayCenter } from '../../components/OverlayCenter';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { UnreadBadge, UnreadBadgeCenter, unreadWords } from '../../components/unread-badge';
import { VirtualTile } from '../../components/virtualizer';
import { UseAsyncSearchOptions, useAsyncSearch } from '../../hooks/useAsyncSearch';
import { useKeyDown } from '../../hooks/useKeyDown';
import { useListFocusIndex } from '../../hooks/useListFocusIndex';
import { navigateAfterModalHistory, useModalHistoryClose } from '../../hooks/useModalHistoryClose';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { highlightText, makeHighlightRegex } from '../../plugins/react-custom-html-parser';
import { atomsOwnerKey, boundAtomsOwnerAtom } from '../../state/hooks/useBindAtoms';
import {
  allParents,
  byActivity,
  byName,
  roomAvatarMxc,
  roomToParentsOf,
  roomToUnreadOf,
} from '../../state/rooms';
import { searchModalAtom } from '../../state/searchModal';
import { normalize } from '../../utils/AsyncSearch';
import { guessBestParent } from '../../utils/bestParent';
import { nameInitials } from '../../utils/common';
import { overlayOpen } from '../../utils/dom';
import { getMxIdLocalPart, getMxIdServer } from '../../utils/matrix';
import { modKeyLabel } from '../../utils/modKey';
import { getOrphanParents } from '../../utils/room';
import type { RoomToParents, Unread } from '../../../types/matrix/room';

const SEARCH_OPTIONS: UseAsyncSearchOptions = {
  matchOptions: { contain: true },
  // The words of a name are apart: "a b" is not in "Cab".
  normalizeOptions: { ignoreWhitespace: false },
};
/** How many rooms are offered before anything is typed. */
const LATEST = 20;

type Kind = 'room' | 'chat' | 'space';
const kindOf = (room: RoomSummary): Kind => {
  if (room.isSpace) return 'space';
  return room.isDirect ? 'chat' : 'room';
};

const KINDS = new Map<string, Kind>([
  ['#', 'room'],
  ['@', 'chat'],
  ['*', 'space'],
]);
/** What is typed: a kind its first letter names, and the words to look for. */
const readTyped = (typed: string): { kind?: Kind; words: string } => {
  const text = typed.trim();
  const kind = KINDS.get(text[0]);
  return { kind, words: kind ? text.slice(1) : text };
};

/** The other person of a direct chat; of one with nobody else, the user. */
const partnerOf = (room: RoomSummary, account: string) => room.dmPartner ?? account;

/** The account's rooms as they are now, and what is worked out over all of them. */
const useJoinedRooms = () => {
  const account = useAccount();
  const all = useStreamItems('rooms', {}, account);
  const spaces = useHeldStreamItems('spaces', {}, account, true);
  return useMemo(() => {
    const byId = new Map(
      all.filter((room) => room.membership === 'joined').map((room) => [room.roomId, room])
    );
    const parents = roomToParentsOf(spaces);
    return { byId, parents, unread: roomToUnreadOf(all, parents) };
  }, [all, spaces]);
};
type JoinedRooms = ReturnType<typeof useJoinedRooms>;

/** What is offered of a kind before any words are typed. */
const offered = ({ byId, parents }: JoinedRooms, ids: string[], kind: Kind | undefined) => {
  const rooms = { get: (id: string) => byId.get(id), all: () => [...byId.values()] };
  if (kind === 'space') {
    const inSpace = (id: string) => (parents.get(id)?.size ? 1 : 0);
    const names = byName(rooms);
    return [...ids].sort((a, b) => inSpace(a) - inSpace(b) || names(a, b));
  }
  const chats = kind ? ids : ids.filter((id) => !byId.get(id)?.isSpace);
  return [...chats].sort(byActivity(rooms)).slice(0, LATEST);
};

/** The rooms to list for what is typed; the last ones stay until they are found. */
const useFoundRooms = (joined: JoinedRooms, typed: string) => {
  const { byId } = joined;
  const account = useAccount();
  const signIn = useSignIn();
  const { kind, words } = readTyped(typed);
  const query = normalize(words, SEARCH_OPTIONS.normalizeOptions);

  const searched = useMemo(
    () =>
      [...byId.values()]
        .filter((room) => !kind || kindOf(room) === kind)
        .map((room) => room.roomId)
        .sort(),
    [byId, kind]
  );
  const textsOf = useCallback(
    (roomId: string) => {
      const room = byId.get(roomId);
      if (!room) return [];
      const user = room.isDirect && getMxIdLocalPart(partnerOf(room, account));
      return user ? [room.name, user] : [room.name];
    },
    [byId, account]
  );
  const [result, search] = useAsyncSearch(
    searched,
    textsOf,
    SEARCH_OPTIONS,
    `${account}\n${signIn ?? ''}\n${kind ?? ''}`
  );

  const latest = useMemo(
    () => (query ? undefined : offered(joined, searched, kind)),
    [query, joined, searched, kind]
  );
  const found = latest ?? (result?.query === query ? result.items : undefined);
  const shown = useRef({ ids: found ?? [], query, words });
  if (found) shown.current = { ids: found, query, words };
  return {
    ids: shown.current.ids.filter((id) => byId.has(id)),
    query: shown.current.query,
    words: shown.current.words,
    /** The rooms are those for what is typed. */
    settled: !!found,
    search: (text: string) => search(readTyped(text).words),
  };
};

/**
 * The space a room is listed under, the outermost one, and the nearest one if
 * that is another. Where there are several, those that share the room's people.
 * Only for the account on the screen is more read to tell that.
 */
const useSpacesOf = (
  roomId: string,
  parents: RoomToParents
): { top: string | undefined; nearest: string | undefined } => {
  const account = useAccount();
  const signIn = useSignIn();
  const onScreen = useAtomValue(boundAtomsOwnerAtom) === atomsOwnerKey(account, signIn);
  const tops = getOrphanParents(parents, roomId);
  const direct = [...(parents.get(roomId) ?? [])];

  const several = [tops, direct].filter((spaces) => spaces.length > 1).flat();
  const read = onScreen && several.length > 0 ? [...new Set([roomId, ...several])] : [];
  const details = useStreamValuesOfMany(
    'room',
    read.map((id) => ({ roomId: id })),
    account
  );
  const detailsOf = (id: string) => details[read.indexOf(id)];

  const top = guessBestParent(roomId, tops, detailsOf);
  const within = direct.filter((id) => !top || id === top || allParents(parents, id).has(top));
  const nearest = guessBestParent(roomId, within, detailsOf);
  return { top, nearest: nearest === top ? undefined : nearest };
};

type RoomRowProps = {
  room: RoomSummary;
  joined: JoinedRooms;
  unread: Unread | undefined;
  index: number;
  marked: boolean;
  /** Marks what matches in a text. */
  highlight: (text: string) => ReactNode;
  onSelect: (room: RoomSummary) => void;
};
function RoomRow({ room, joined, unread, index, marked, highlight, onSelect }: RoomRowProps) {
  const account = useAccount();
  const { byId, parents } = joined;
  const { roomId, name, isDirect, isSpace } = room;
  const { top, nearest } = useSpacesOf(roomId, parents);

  const partner = partnerOf(room, account);
  const user = getMxIdLocalPart(partner);
  const nearestName = nearest && byId.get(nearest)?.name;
  const chatWith = user && <>@{highlight(user)}</>;
  const beside = isDirect ? chatWith : nearestName && `— ${nearestName}`;
  const atEnd = isDirect ? getMxIdServer(partner) : top && byId.get(top)?.name;

  return (
    <MenuItem
      type="button"
      data-room-id={roomId}
      data-space={isSpace}
      data-focus-index={index}
      aria-pressed={marked}
      variant={marked ? 'Primary' : 'Surface'}
      size="400"
      radii="400"
      onClick={() => onSelect(room)}
      before={
        <Avatar size="200" radii={isDirect ? '400' : '300'}>
          {isDirect || isSpace ? (
            <RoomAvatar
              roomId={roomId}
              src={roomAvatarMxc(room, isDirect)}
              alt={name}
              renderFallback={() => (
                <Text as="span" size="H6">
                  {nameInitials(name)}
                </Text>
              )}
            />
          ) : (
            <RoomIcon size="100" joinRule={room.joinRule} roomType={room.roomType} />
          )}
        </Avatar>
      }
      after={
        <Box alignItems="Center" gap="200" style={{ maxWidth: '50%' }}>
          {atEnd && (
            <Text size="T200" priority="300" truncate>
              <b>{atEnd}</b>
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
    >
      <Box grow="Yes" alignItems="Center" gap="100">
        <Text size="T400" truncate>
          {highlight(name)}
        </Text>
        {beside && (
          <Text as="span" size="T200" priority="300" truncate style={{ flexShrink: 0.5 }}>
            {beside}
          </Text>
        )}
      </Box>
    </MenuItem>
  );
}

function Nothing({ title, children }: { title: string; children: string }) {
  return (
    <Box direction="Column" alignItems="Center" gap="100" style={{ paddingTop: config.space.S700 }}>
      <Text size="H6" align="Center">
        {title}
      </Text>
      <Text size="T200" align="Center">
        {children}
      </Text>
    </Box>
  );
}

type SearchContentProps = {
  requestClose: () => void;
  /** Takes the pick, instead of the room being opened. */
  onSelectRoom?: (roomId: string, isSpace: boolean) => void;
  /** What stands over the search box. */
  header?: ReactNode;
  placeholder?: string;
};
/** The search box with the rooms under it, wherever it stands. */
export function SearchContent({
  requestClose,
  onSelectRoom,
  header,
  placeholder = 'Search in Room, DM, and Space names',
}: SearchContentProps) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const joined = useJoinedRooms();
  const loading = useStreamStatus('rooms', {}, useAccount()) === 'loading';
  const [typed, setTyped] = useState('');
  const { ids, query, words, settled, search } = useFoundRooms(joined, typed);

  const { index: marked, next, previous, reset } = useListFocusIndex(ids.length, 0);
  // Rooms at the end are gone: the last one that is left has the mark.
  if (marked > 0 && marked >= ids.length) previous();

  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: ids.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => ids[index],
    estimateSize: () => 40,
    overscan: 20,
    paddingStart: 16,
    paddingEnd: 16,
  });
  const movedByKey = useRef(false);
  useLayoutEffect(() => {
    if (movedByKey.current) virtualizer.scrollToIndex(marked, { align: 'center' });
    movedByKey.current = false;
  }, [marked, virtualizer]);

  const regex = useMemo(() => makeHighlightRegex(query.split(' ')), [query]);
  const highlight = (text: string) => (regex ? highlightText(regex, [text]) : text);

  const onSelect = ({ roomId, isSpace }: RoomSummary) => {
    if (onSelectRoom) {
      onSelectRoom(roomId, isSpace);
      return;
    }
    // The search's own step in the history is gone before there is a new one.
    navigateAfterModalHistory(() => (isSpace ? navigateSpace(roomId) : navigateRoom(roomId)));
    requestClose();
  };

  /** What was sent with Return before its rooms were found: it opens once they are. */
  const sent = useRef<string>(undefined);
  const openMarked = () => {
    sent.current = undefined;
    const room = joined.byId.get(ids[marked]);
    if (room) onSelect(room);
  };
  useEffect(() => {
    if (settled && sent.current === typed) openMarked();
  });

  const onChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    sent.current = undefined;
    setTyped(evt.target.value);
    search(evt.target.value);
    reset();
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };
  const onKeyDown: KeyboardEventHandler<HTMLInputElement> = (evt) => {
    // These keys belong to an input method while it composes.
    if (evt.nativeEvent.isComposing) return;
    const move =
      (isKeyHotkey('arrowdown', evt) && next) || (isKeyHotkey('arrowup', evt) && previous);
    if (move) {
      evt.preventDefault();
      movedByKey.current = true;
      move();
    } else if (isKeyHotkey('enter', evt)) {
      evt.preventDefault();
      // What was typed last can be newer than the list.
      const { value } = evt.currentTarget;
      if (settled && value === typed) openMarked();
      else sent.current = value;
    }
  };

  const drawList = () => {
    if (ids.length > 0) {
      return (
        <div
          style={{
            position: 'relative',
            height: virtualizer.getTotalSize(),
            margin: `0 ${config.space.S200} 0 ${config.space.S400}`,
          }}
        >
          {virtualizer.getVirtualItems().map((item) => {
            const room = joined.byId.get(ids[item.index]);
            return (
              room && (
                <VirtualTile key={item.key} virtualItem={item} ref={virtualizer.measureElement}>
                  <RoomRow
                    room={room}
                    joined={joined}
                    unread={joined.unread.get(room.roomId)}
                    index={item.index}
                    marked={item.index === marked}
                    highlight={highlight}
                    onSelect={onSelect}
                  />
                </VirtualTile>
              )
            );
          })}
        </div>
      );
    }
    if (loading) {
      return (
        <Box
          justifyContent="Center"
          style={{ paddingTop: config.space.S700 }}
          aria-busy
          data-testid="search-rooms-loading"
        >
          <Spinner variant="Secondary" />
        </Box>
      );
    }
    return query ? (
      <Nothing title="No Rooms Found">{`No rooms matched "${words.trim()}".`}</Nothing>
    ) : (
      <Nothing title="No Rooms Yet">You do not have any rooms to show yet.</Nothing>
    );
  };

  return (
    <>
      {header}
      <Box
        shrink="No"
        direction="Column"
        style={{ padding: `${config.space.S400} ${config.space.S400} 0` }}
      >
        <Input
          size="500"
          variant="Background"
          radii="400"
          outlined
          before={<Icon size="200" src={Icons.Search} />}
          placeholder={placeholder}
          // On a phone the keyboard waits for a tap on the box.
          autoFocus={!phone}
          onChange={onChange}
          onKeyDown={onKeyDown}
        />
      </Box>
      <Box grow="Yes" style={{ minHeight: 0 }}>
        <Scroll ref={scrollRef} size="300" hideTrack>
          {drawList()}
        </Scroll>
      </Box>
      {!phone && (
        <>
          <Line size="300" />
          <Box shrink="No" justifyContent="Center" style={{ padding: config.space.S200 }}>
            <Text size="T200" priority="300">
              Type <b>#</b> for rooms, <b>@</b> for DMs and <b>*</b> for spaces. Hotkey:{' '}
              <b>{modKeyLabel()} + k</b>
            </Text>
          </Box>
        </>
      )}
    </>
  );
}

/** One Escape closes the search with something typed in it, too: nothing is lost. */
const closesOnEscape = (evt: KeyboardEvent): boolean => {
  if (evt.isComposing || evt.keyCode === 229) return false;
  evt.stopPropagation();
  return true;
};

type SearchProps = SearchContentProps & {
  maxHeight?: number;
  /** Back closes it on a touch screen. */
  history?: boolean;
};
/** The room search over the page: a dialog, on a phone the whole window. */
export function Search({ maxHeight = 400, history = true, ...content }: SearchProps) {
  const { requestClose } = content;
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  useModalHistoryClose('search', requestClose, history);
  if (phone) {
    return (
      <FullScreenView
        title="Find Rooms"
        scope="search"
        variant="Surface"
        requestClose={requestClose}
        manageHistory={false}
        escapeCloses={closesOnEscape}
      >
        <SearchContent {...content} />
      </FullScreenView>
    );
  }
  return (
    <Overlay open>
      <OverlayCenter>
        <DialogTrap
          requestClose={requestClose}
          focusTrapOptions={{ escapeDeactivates: closesOnEscape }}
        >
          <Modal
            size="400"
            style={{
              // As high whatever it lists.
              height: `min(${toRem(maxHeight)}, 90vh)`,
              maxHeight: '100%',
              borderRadius: config.radii.R500,
            }}
          >
            <SearchContent {...content} />
          </Modal>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}

/** The room search of the client, which its shortcut opens and closes. */
export function SearchModalRenderer() {
  const [open, setOpen] = useAtom(searchModalAtom);

  useKeyDown(window, (evt) => {
    if (!isKeyHotkey('mod+k', evt)) return;
    // The browser has a use for this key too.
    evt.preventDefault();
    if (evt.repeat) return;
    if (open) setOpen(false);
    else if (!overlayOpen()) setOpen(true);
  });

  return open && <Search requestClose={() => setOpen(false)} />;
}
