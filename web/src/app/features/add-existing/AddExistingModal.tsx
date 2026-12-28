import React, {
  ChangeEvent,
  KeyboardEvent,
  ReactNode,
  useCallback,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  Avatar,
  Box,
  Button,
  Header,
  Icon,
  IconButton,
  Icons,
  Input,
  Menu,
  MenuItem,
  Modal,
  Scroll,
  Spinner,
  Text,
} from 'folds';
import { useAccount, useStreamItem, useStreamItems } from '../../../backend/hooks';
import type { RoomSummary } from '../../../backend/protocol.gen';
import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { UseAsyncSearchOptions, useAsyncSearch } from '../../hooks/useAsyncSearch';
import { useRooms } from '../../hooks/useRooms';
import { useFrameAsOpened } from '../../hooks/useFrameAsOpened';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { highlightText, makeHighlightRegex } from '../../plugins/react-custom-html-parser';
import { byName, roomAvatarMxc, chatPerson } from '../../state/rooms';
import { nameInitials } from '../../utils/common';
import { belongsToComposing } from '../../utils/keyboard';
import { textScale } from '../../utils/textScale';
import { mobileOrTablet } from '../../utils/user-agent';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { inWords, useAddToSpace } from './useAddToSpace';
import * as css from './addExisting.css';

const TITLE = 'Add Existing';
const SEARCH: UseAsyncSearchOptions = {
  limit: 500,
  matchOptions: { contain: true },
  // The words of a name are apart.
  normalizeOptions: { ignoreWhitespace: false },
};

/** A room as it is found: by its name. */
type Offer = { roomId: string; name: string };
const nameOf = (offer: Offer): string => offer.name;

const sameOffers = (a: Offer[], b: Offer[]): boolean =>
  a.length === b.length &&
  a.every(({ roomId, name }, at) => b[at].roomId === roomId && b[at].name === name);

/**
 * The rooms, or the spaces, the account is in and that the space does not list
 * yet, by name. The same list as long as they and their names stay: the search
 * begins anew for another one.
 */
const useOffers = (spaceId: string, ofSpaces: boolean): Offer[] => {
  const account = useAccount();
  const rooms = useRooms();
  const known = useStreamItems('rooms', {}, account);
  const space = useStreamItem('spaces', {}, account, spaceId);
  const offers = useMemo(() => {
    const listed = new Set(space?.children.map(({ roomId }) => roomId));
    const inOrder = byName(rooms);
    return known
      .filter(
        ({ roomId, membership, isSpace }) =>
          membership === 'joined' &&
          isSpace === ofSpaces &&
          roomId !== spaceId &&
          !listed.has(roomId)
      )
      .map(({ roomId, name }) => ({ roomId, name }))
      .sort((a, b) => inOrder(a.roomId, b.roomId));
  }, [known, rooms, space, spaceId, ofSpaces]);

  const last = useRef(offers);
  if (!sameOffers(last.current, offers)) last.current = offers;
  return last.current;
};

/** A person's or a space's picture; a room's sign says who can join it. */
function RoomFace({ room }: { room: RoomSummary }) {
  const mediaUrl = useMediaUrl();
  const { roomId, name, isDirect, isSpace, joinRule, roomType } = room;
  if (!isDirect && !isSpace) {
    return (
      <Avatar size="200" radii="300">
        <RoomIcon size="200" joinRule={joinRule} roomType={roomType} />
      </Avatar>
    );
  }
  return (
    <Avatar size="200" radii="400">
      <RoomAvatar
        roomId={roomId}
        src={mediaUrl(roomAvatarMxc(room, isDirect), 96)}
        person={chatPerson(room)}
        renderFallback={() => <Text size="H6">{nameInitials(name)}</Text>}
      />
    </Avatar>
  );
}

type RoomRowProps = {
  room: RoomSummary;
  picked: boolean;
  busy: boolean;
  /** Its name, with what was found in it marked. */
  children: ReactNode;
  onPick: () => void;
};
function RoomRow({ room, picked, busy, children, onPick }: RoomRowProps) {
  return (
    <MenuItem
      type="button"
      data-room-id={room.roomId}
      size="400"
      radii="400"
      variant={picked ? 'Success' : 'Surface'}
      aria-pressed={picked}
      aria-disabled={busy || undefined}
      onClick={busy ? undefined : onPick}
      before={<RoomFace room={room} />}
      after={picked ? <Icon size="200" src={Icons.Check} /> : undefined}
    >
      <Box grow="Yes" style={{ minWidth: 0 }}>
        <Text size="T400" truncate>
          {children}
        </Text>
      </Box>
    </MenuItem>
  );
}

function Nothing({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className={css.Nothing}>
      <Text size="H6">{title}</Text>
      <Text size="T200">{children}</Text>
    </div>
  );
}

/** Between the upper edge of what scrolls and the first row, in px at the usual text size. */
const ABOVE_ROWS = 72;
const ROW = { height: 40, gap: 4 };

type AddExistingProps = {
  parentId: string;
  /** Offers spaces, not rooms. */
  space?: boolean;
  requestClose: () => void;
};

function Offers({ parentId, space = false, requestClose }: AddExistingProps) {
  const rooms = useRooms();
  const offers = useOffers(parentId, space);
  const [found, search, showAll] = useAsyncSearch(offers, nameOf, SEARCH, space);

  // In the order they were picked, also those that are not in the list now.
  const [picked, setPicked] = useState<readonly string[]>([]);
  const [failure, setFailure] = useState<string>();
  const { busy, add } = useAddToSpace(parentId, (failed, tried) => {
    if (failed.length === 0) {
      requestClose();
      return;
    }
    setPicked(failed.map(({ roomId }) => roomId));
    setFailure(
      `${failed.length} of ${tried} could not be added: ${inWords(failed)}. Please try again.`
    );
  });
  const toggle = (roomId: string) =>
    setPicked((now) =>
      now.includes(roomId) ? now.filter((one) => one !== roomId) : [...now, roomId]
    );
  const apply = () => {
    if (busy || picked.length === 0) return;
    setFailure(undefined);
    add(picked);
  };

  const ids = useMemo(() => {
    if (!found) return offers.map(({ roomId }) => roomId);
    const there = new Set(offers.map(({ roomId }) => roomId));
    return found.items.map(({ roomId }) => roomId).filter((roomId) => there.has(roomId));
  }, [found, offers]);
  const regex = useMemo(() => makeHighlightRegex(found?.query.split(/\s/) ?? []), [found]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const scale = textScale();
  const above = ABOVE_ROWS * scale;
  const virtualizer = useVirtualizer({
    count: ids.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: useCallback((index: number) => ids[index], [ids]),
    estimateSize: () => ROW.height * scale,
    gap: ROW.gap * scale,
    scrollMargin: above,
    overscan: 10,
  });

  const kind = space ? 'Spaces' : 'Rooms';
  return (
    <div className={css.Below}>
      <Scroll ref={scrollRef} size="300" hideTrack>
        <div className={css.Content}>
          <div className={css.Field}>
            <Input
              size="400"
              radii="400"
              variant="Background"
              outlined
              placeholder="Search"
              aria-label="Search"
              before={<Icon size="200" src={Icons.Search} />}
              onChange={(evt: ChangeEvent<HTMLInputElement>) => {
                const typed = evt.target.value.trim();
                if (typed) search(typed);
                else showAll();
              }}
              onKeyDown={(evt: KeyboardEvent<HTMLInputElement>) => {
                if (evt.key !== 'Enter' || belongsToComposing(evt.nativeEvent)) return;
                evt.preventDefault();
                apply();
              }}
            />
          </div>
          {ids.length > 0 && (
            <div className={css.Rows} style={{ height: virtualizer.getTotalSize() }}>
              {virtualizer.getVirtualItems().map(({ index, start }) => {
                const room = rooms.get(ids[index]);
                return (
                  room && (
                    <div key={room.roomId} className={css.Row} style={{ top: start - above }}>
                      <RoomRow
                        room={room}
                        picked={picked.includes(room.roomId)}
                        busy={busy}
                        onPick={() => toggle(room.roomId)}
                      >
                        {regex ? highlightText(regex, [room.name]) : room.name}
                      </RoomRow>
                    </div>
                  )
                );
              })}
            </div>
          )}
          {ids.length === 0 &&
            (found ? (
              <Nothing title="No Match Found">{`No match found for "${found.query}".`}</Nothing>
            ) : (
              <Nothing title={`No ${kind}`}>
                {`You do not have any ${kind} to display yet.`}
              </Nothing>
            ))}
          {picked.length > 0 && (
            <Menu className={css.Bar} variant="Success">
              <Text size="T200" className={css.BarWords}>
                <b>{failure ?? `Apply when ready. (${picked.length} Selected)`}</b>
              </Text>
              <Button
                type="button"
                size="300"
                radii="300"
                variant="Success"
                fill="None"
                aria-disabled={busy || undefined}
                onClick={() => {
                  if (busy) return;
                  setPicked([]);
                  setFailure(undefined);
                }}
              >
                <Text size="B300">Reset</Text>
              </Button>
              <Button
                type="button"
                size="300"
                radii="300"
                variant="Success"
                aria-disabled={busy || undefined}
                before={busy ? <Spinner size="100" variant="Success" fill="Solid" /> : undefined}
                onClick={apply}
              >
                <Text size="B300">Apply Changes</Text>
              </Button>
            </Menu>
          )}
        </div>
      </Scroll>
    </div>
  );
}

/** Adds rooms, or spaces, that the account is in to a space. */
export function AddExistingModal(props: AddExistingProps) {
  const { requestClose } = props;
  const titleId = useId();
  const page = useFrameAsOpened(useScreenSizeContext() === ScreenSize.Mobile || mobileOrTablet());
  const content = (
    <>
      <Header className={css.Head} variant="Surface" size="500">
        <Box grow="Yes">
          <Text as="h2" id={titleId} size="H4">
            {TITLE}
          </Text>
        </Box>
        <IconButton type="button" size="300" radii="300" aria-label="Close" onClick={requestClose}>
          <Icon src={Icons.Cross} />
        </IconButton>
      </Header>
      <Offers {...props} />
    </>
  );
  return (
    <DrawerOrModal
      open
      desktopContent
      mobilePresentation="fullscreen"
      scope="add-existing"
      label={TITLE}
      requestClose={requestClose}
    >
      {page ? (
        content
      ) : (
        <Modal variant="Surface" size="300" role="dialog" aria-modal aria-labelledby={titleId}>
          {content}
        </Modal>
      )}
    </DrawerOrModal>
  );
}
