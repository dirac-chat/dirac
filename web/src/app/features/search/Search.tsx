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
import { DialogErrorBoundary } from '../../components/error-boundary';
import { OverlayCenter } from '../../components/OverlayCenter';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { UnreadBadge, UnreadBadgeCenter, unreadWords } from '../../components/unread-badge';
import { UseAsyncSearchOptions, useAsyncSearch } from '../../hooks/useAsyncSearch';
import { useKeyDown } from '../../hooks/useKeyDown';
import { useListFocusIndex } from '../../hooks/useListFocusIndex';
import { navigateAfterModalHistory, useModalHistoryClose } from '../../hooks/useModalHistoryClose';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useFrameAsOpened } from '../../hooks/useFrameAsOpened';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { highlightText, makeHighlightRegex } from '../../plugins/react-custom-html-parser';
import { atomsOwnerKey, boundAtomsOwnerAtom } from '../../state/hooks/useBindAtoms';
import {
  byActivity,
  roomAvatarMxc,
  roomToParentsOf,
  roomToUnreadOf,
  chatPerson,
} from '../../state/rooms';
import { searchModalAtom } from '../../state/searchModal';
import { normalize } from '../../utils/AsyncSearch';
import { guessBestParent } from '../../utils/bestParent';
import { nameInitials } from '../../utils/common';
import { belongsToComposing } from '../../utils/keyboard';
import { getMxIdLocalPart, getMxIdServer } from '../../utils/matrix';
import { modKeyLabel } from '../../utils/modKey';
import { getOrphanParents } from '../../utils/room';
import { textScale } from '../../utils/textScale';
import { shownHeight } from '../../styles/shownHeight';
import type { Unread } from '../../../types/matrix/room';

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

/** Said while the account has nothing of what is asked for. */
const NONE_YET: Record<Kind | 'any', string> = {
  any: 'No rooms or direct chats yet',
  room: 'No rooms yet',
  chat: 'No direct chats yet',
  space: 'No spaces yet',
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
    return { byId, parents, unread: roomToUnreadOf(all, parents), none: all.length === 0 };
  }, [all, spaces]);
};
type JoinedRooms = ReturnType<typeof useJoinedRooms>;

/** What is offered of a kind before any words are typed: the latest, or every space. */
const offered = ({ byId }: JoinedRooms, ids: string[], kind: Kind | undefined) => {
  if (kind === 'space') return ids;
  const rooms = { get: (id: string) => byId.get(id), all: () => [...byId.values()] };
  const chats = kind ? ids : ids.filter((id) => !byId.get(id)?.isSpace);
  return [...chats].sort(byActivity(rooms)).slice(0, LATEST);
};

/** Of rooms found equally well those of the first kind come first, then as the account has them. */
const KIND_ORDER: Kind[] = ['room', 'chat', 'space'];
const NOTHING_YET: string[] = [];

/** The rooms to list for what is typed: none that were found for anything else. */
const useFoundRooms = (joined: JoinedRooms, typed: string) => {
  const { byId } = joined;
  const account = useAccount();
  const signIn = useSignIn();
  const { kind, words } = readTyped(typed);
  const query = normalize(words, SEARCH_OPTIONS.normalizeOptions);

  const searched = useMemo(() => {
    const rooms = [...byId.values()];
    return (kind ? [kind] : KIND_ORDER).flatMap((one) =>
      rooms.filter((room) => kindOf(room) === one).map((room) => room.roomId)
    );
  }, [byId, kind]);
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
  return {
    ids: (found ?? NOTHING_YET).filter((id) => byId.has(id)),
    kind,
    query,
    /** The search for what is typed is over. */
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
  { byId, parents }: JoinedRooms
): { top: string | undefined; nearest: string | undefined } => {
  const account = useAccount();
  const signIn = useSignIn();
  const onScreen = useAtomValue(boundAtomsOwnerAtom) === atomsOwnerKey(account, signIn);
  // One that is being left has no name any more.
  const known = (id: string) => byId.has(id);
  const tops = getOrphanParents(parents, roomId).filter(known);
  const direct = [...(parents.get(roomId) ?? [])].filter(known);

  const several = [tops, direct].filter((spaces) => spaces.length > 1).flat();
  const read = onScreen && several.length > 0 ? [...new Set([roomId, ...several])] : [];
  const details = useStreamValuesOfMany(
    'room',
    read.map((id) => ({ roomId: id })),
    account
  );
  const detailsOf = (id: string) => details[read.indexOf(id)];

  const top = guessBestParent(roomId, tops, detailsOf);
  const nearest = guessBestParent(roomId, direct, detailsOf);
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
  const { byId } = joined;
  const { roomId, name, isDirect, isSpace } = room;
  const { top, nearest } = useSpacesOf(roomId, joined);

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
              person={chatPerson(room)}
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
        <Box gap="100">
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
          <Text as="span" size="T200" priority="300" truncate>
            {beside}
          </Text>
        )}
      </Box>
    </MenuItem>
  );
}

const UNDER_THE_BOX = { paddingTop: config.space.S700 };

/** Says in the middle of the list's place that there are no rooms. */
function Nothing({ title }: { title: string }) {
  return (
    <Box
      grow="Yes"
      direction="Column"
      alignItems="Center"
      justifyContent="Center"
      gap="100"
      style={UNDER_THE_BOX}
    >
      <Text size="H6" align="Center">
        {title}
      </Text>
    </Box>
  );
}

/** At the foot: what the prefixes are for, and which keys open the search. */
function Hints() {
  const key = (name: string) => <b>{name}</b>;
  return (
    <Box direction="Column" shrink="No">
      <Line size="300" />
      <Text
        priority="300"
        size="T200"
        style={{ margin: `${config.space.S200} auto`, padding: `0 ${config.space.S200}` }}
      >
        Start with {key('#')} for rooms, {key('@')} for direct chats or {key('*')} for spaces.{' '}
        {key(`${modKeyLabel()}+K`)} opens Find Rooms.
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
  placeholder = 'Search rooms, direct chats and spaces by name',
}: SearchContentProps) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const joined = useJoinedRooms();
  const loading = useStreamStatus('rooms', {}, useAccount()) === 'loading' && joined.none;
  const [typed, setTyped] = useState('');
  const { ids, kind, query, settled, search } = useFoundRooms(joined, typed);

  const { index: marked, next, previous, reset } = useListFocusIndex(ids.length, 0);
  // Rooms at the end are gone: the last one that is left has the mark.
  if (marked > 0 && marked >= ids.length) previous();

  const scrollRef = useRef<HTMLDivElement>(null);
  const scale = textScale();
  const virtualizer = useVirtualizer({
    count: ids.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => ids[index],
    estimateSize: () => 40 * scale,
    overscan: 20,
    paddingStart: 16 * scale,
    paddingEnd: 16 * scale,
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
    // The search's own step in the history is gone before there is a new one,
    // and the search stays until the room takes its place.
    navigateAfterModalHistory(() => {
      if (isSpace) navigateSpace(roomId);
      else navigateRoom(roomId);
      requestClose();
    });
  };

  // Enter pressed while the search for these words runs is for its first result.
  const enterWaits = useRef(false);
  useEffect(() => {
    if (!enterWaits.current || !settled) return;
    enterWaits.current = false;
    const first = joined.byId.get(ids[0]);
    if (first) onSelect(first);
  });

  const onChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    enterWaits.current = false;
    setTyped(evt.target.value);
    search(evt.target.value);
    reset();
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };
  const onKeyDown: KeyboardEventHandler<HTMLInputElement> = (evt) => {
    // These keys belong to an input method while it composes.
    if (belongsToComposing(evt.nativeEvent)) return;
    const move =
      (isKeyHotkey('arrowdown', evt) && next) || (isKeyHotkey('arrowup', evt) && previous);
    if (move) {
      evt.preventDefault();
      enterWaits.current = false;
      movedByKey.current = true;
      move();
    } else if (isKeyHotkey('enter', evt)) {
      evt.preventDefault();
      // What was typed last can be newer than the list.
      const room = evt.currentTarget.value === typed && joined.byId.get(ids[marked]);
      if (room) onSelect(room);
      else enterWaits.current = !settled;
    }
  };

  const drawList = () => {
    if (ids.length > 0) {
      const drawn = virtualizer.getVirtualItems();
      return (
        <Scroll ref={scrollRef} size="300" hideTrack>
          <div
            style={{
              boxSizing: 'border-box',
              height: virtualizer.getTotalSize(),
              paddingTop: drawn[0]?.start,
              margin: `0 ${config.space.S200} 0 ${config.space.S400}`,
            }}
          >
            {drawn.map(({ key, index }) => {
              const room = joined.byId.get(ids[index]);
              return (
                room && (
                  // One after the other: the frame of a focused one lies over the next.
                  <div key={key} data-index={index} ref={virtualizer.measureElement}>
                    <RoomRow
                      room={room}
                      joined={joined}
                      unread={joined.unread.get(room.roomId)}
                      index={index}
                      marked={index === marked}
                      highlight={highlight}
                      onSelect={onSelect}
                    />
                  </div>
                )
              );
            })}
          </div>
        </Scroll>
      );
    }
    if (loading) {
      return (
        <Box
          grow="Yes"
          justifyContent="Center"
          style={UNDER_THE_BOX}
          aria-busy
          data-testid="search-rooms-loading"
        >
          <Spinner variant="Secondary" />
        </Box>
      );
    }
    // While it still searches there is nothing to say.
    if (!settled) return null;
    return <Nothing title={query ? 'No matches found' : NONE_YET[kind ?? 'any']} />;
  };

  return (
    <>
      {header && (
        <div style={{ flexShrink: 0 }}>
          {header}
          <Line size="300" />
        </div>
      )}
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
        {drawList()}
      </Box>
      {!phone && <Hints />}
    </>
  );
}

/** One Escape closes the search with something typed in it, too: nothing is lost. */
const closesOnEscape = (evt: KeyboardEvent): boolean => {
  if (belongsToComposing(evt)) return false;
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
  const asPage = useFrameAsOpened(useScreenSizeContext() === ScreenSize.Mobile);
  useModalHistoryClose('search', requestClose, history);
  if (asPage) {
    return (
      <FullScreenView
        title="Find Rooms"
        scope="search"
        requestClose={requestClose}
        manageHistory={false}
        escapeCloses={closesOnEscape}
        boxed="400"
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
              height: `min(${toRem(maxHeight)}, ${shownHeight(90)})`,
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

/** Whether a dialog or a menu is over the page. The settings are no such thing: they cover it. */
const underDialog = (): boolean => document.querySelector('#portalContainer > *') !== null;

/** The room search of the client, which its shortcut opens and closes. */
export function SearchModalRenderer() {
  const [open, setOpen] = useAtom(searchModalAtom);

  useKeyDown(window, (evt) => {
    if (!isKeyHotkey('mod+k', evt)) return;
    // The browser has a use for this key too.
    evt.preventDefault();
    if (evt.repeat) return;
    if (open) setOpen(false);
    else if (!underDialog()) setOpen(true);
  });

  const close = () => setOpen(false);
  return (
    open && (
      <DialogErrorBoundary label="Search" onClose={close}>
        <Search requestClose={close} />
      </DialogErrorBoundary>
    )
  );
}
