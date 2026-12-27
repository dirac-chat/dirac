import React, {
  FocusEvent,
  MouseEvent,
  MouseEventHandler,
  PointerEvent,
  RefObject,
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import classNames from 'classnames';
import { useAtom } from 'jotai';
import { Avatar, Badge, Icon, IconButton, Icons, Box, RectCords, Text, config } from 'folds';
import { useAccount, useStreamItem } from '../../../backend/hooks';
import type { RoomSummary } from '../../../backend/protocol.gen';
import { StateEvent } from '../../../types/matrix/room';
import { NavItem, NavItemContent, NavItemOptions, NavLink, NavMenu } from '../../components/nav';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { StackedAvatar } from '../../components/stacked-avatar';
import { TypingIndicator } from '../../components/typing-indicator';
import {
  UnreadBadge,
  UnreadBadgeCenter,
  UnreadWords,
  unreadWords,
} from '../../components/unread-badge';
import { UserAvatar } from '../../components/user-avatar';
import { useSelectedRoom } from '../../hooks/router/useSelectedRoom';
import { useCallEmbed, useCallStart } from '../../hooks/useCallEmbed';
import { useDesktopSettings } from '../../hooks/useDesktopSettings';
import { useGoTo } from '../../hooks/useGoTo';
import { useLivekitSupport } from '../../hooks/useLivekitSupport';
import { memberNameWithId, useMembersOf } from '../../hooks/useMembers';
import { useRoomNotificationOverride } from '../../hooks/useNotificationSettings';
import { useOwnPermissions, useRoomDetails } from '../../hooks/useRoomDetails';
import {
  RoomNotificationMode,
  getRoomNotificationModeIcon,
} from '../../hooks/useRoomsNotificationPreferences';
import { useRoomSummary } from '../../hooks/useRooms';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useWarmRoom } from '../../hooks/useWarmRoom';
import { callChatAtom } from '../../state/callEmbed';
import { useCallPreferences } from '../../state/hooks/callPreferences';
import { useRoomUnread } from '../../state/hooks/unread';
import { useSetting } from '../../state/preferences';
import { roomToUnreadAtom } from '../../state/room/roomToUnread';
import { isCallRoom, roomAvatarMxc, chatPerson } from '../../state/rooms';
import { nameInitials } from '../../utils/common';
import { areCallsDisabled, webrtcMissing } from '../../utils/desktop';
import { getMouseEventCords } from '../../utils/dom';
import { giveFocusBack } from '../../utils/focusBack';
import { ownWords } from '../preferences/levels';
import { RoomNavMenu } from './RoomNavMenu';
import * as css from './RoomNavItem.css';

type OngoingCallProps = {
  roomId: string;
  people: string[];
  /** Only their number, beside the options of the row. */
  short: boolean;
};
/** Up to three of those who are in the room's call, and how many they are. */
function OngoingCall({ roomId, people, short }: OngoingCallProps) {
  const shown = people.slice(0, 3);
  const memberOf = useMembersOf(roomId, shown);
  const nobody = <Icon size="50" src={Icons.User} filled />;
  const face = (userId: string) => {
    const member = memberOf(userId);
    const name = memberNameWithId(member, userId);
    return (
      <StackedAvatar key={userId} title={name} size="200" radii="Pill" variant="Background">
        <UserAvatar
          userId={userId}
          alt={name}
          src={member?.avatarUrl}
          renderFallback={() => nobody}
        />
      </StackedAvatar>
    );
  };

  return (
    <span className={css.Call}>
      <span className={css.Faces}>{shown.map(face)}</span>
      <Badge variant="Critical" fill="Solid" size="400" style={{ flexShrink: 0 }}>
        <Text as="span" size="L400" truncate>
          {short ? people.length : `${people.length} Live`}
        </Text>
      </Badge>
    </span>
  );
}

/** Shows and hides the chat beside a call, from the open row of the call's room. */
function ChatOption({ room }: { room: RoomSummary }) {
  const [shown, setShown] = useAtom(callChatAtom);
  const inCallHere = useCallEmbed()?.roomId === room.roomId;
  if (!inCallHere && !isCallRoom(room)) return null;
  return (
    <IconButton
      type="button"
      size="300"
      radii="300"
      variant="Background"
      fill="None"
      aria-label="Show chat"
      aria-pressed={shown}
      onClick={() => setShown(!shown)}
    >
      <Icon size="50" src={Icons.Message} filled={shown} />
    </IconButton>
  );
}

/** Whether a row is about to be used: what the pointer or the focus did last decides. */
const useNear = () => {
  const [near, setNear] = useState(false);
  const on = {
    onPointerEnter: (evt: PointerEvent) => {
      if (evt.pointerType !== 'touch') setNear(true);
    },
    onPointerLeave: (evt: PointerEvent) => {
      if (evt.pointerType !== 'touch') setNear(false);
    },
    onFocus: () => setNear(true),
    onBlur: (evt: FocusEvent) => {
      // From the link to the options the row keeps it.
      if (!evt.currentTarget.contains(evt.relatedTarget)) setNear(false);
    },
  };
  return [near, on] as const;
};

/** The keyboard goes on in the list when the row it is on goes, or moves to another section. */
const useHandOver = (rowRef: RefObject<HTMLElement | null>) => {
  useLayoutEffect(() => {
    const row = rowRef.current;
    return () => {
      const focused = row?.querySelector(':focus-visible');
      if (focused) giveFocusBack(focused);
    };
  }, [rowRef]);
};

type Press = (() => void) | undefined;

/**
 * What a press on the row of the call room that is open does: it joins the
 * room's call, where its Join button would. Drawn for that one row alone.
 */
function JoinPress({
  room,
  direct,
  pressRef,
}: {
  room: RoomSummary;
  direct: boolean;
  pressRef: RefObject<Press>;
}) {
  const { roomId, call } = room;
  const canCall = useOwnPermissions(useRoomDetails(roomId)).stateEvent(
    StateEvent.GroupCallMemberPrefix
  );
  const inCallHere = useCallEmbed() !== undefined;
  const livekitSupported = useLivekitSupport();
  const desktopSettings = useDesktopSettings();
  const callsDisabled = desktopSettings ? desktopSettings.callsDisabled : areCallsDisabled();
  const startCall = useCallStart(direct);
  const { microphone, video, sound } = useCallPreferences();
  const ongoing = !!call?.participants.length;
  const canJoin =
    canCall &&
    !inCallHere &&
    !call?.mine &&
    !callsDisabled &&
    !webrtcMissing() &&
    (livekitSupported || ongoing);

  useEffect(() => {
    const press = pressRef;
    press.current = canJoin
      ? () => startCall(roomId, ongoing, { microphone, video, sound })
      : undefined;
    return () => {
      press.current = undefined;
    };
  });
  return null;
}

type RoomNavItemProps = {
  roomId: string;
  selected: boolean;
  linkPath: string;
  notificationMode?: RoomNotificationMode;
  showAvatar?: boolean;
  direct?: boolean;
  /** Given what the row is dragged by: its picture, which then stands beside the link. */
  dragHandleRef?: RefObject<HTMLElement | null>;
};
function RoomRow({
  room,
  selected,
  linkPath,
  notificationMode = 'default',
  showAvatar = false,
  direct = false,
  dragHandleRef,
}: Omit<RoomNavItemProps, 'roomId'> & { room: RoomSummary }) {
  const { roomId, name } = room;
  const unread = useRoomUnread(roomId, roomToUnreadAtom);
  const own = ownWords(useRoomNotificationOverride(roomId));
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const roomIsOpen = useSelectedRoom() !== undefined;
  const [activity] = useSetting('activity');
  const typers = useStreamItem('typingRooms', {}, useAccount(), roomId)?.userIds.length ?? 0;
  const typing = typers > 0 && activity && !unread && !selected && notificationMode !== 'muted';

  const [cords, setCords] = useState<RectCords>();
  const byPointer = cords?.width === 0;
  const [near, on] = useNear();
  const showsOptions = near || !!cords;
  const rowRef = useRef<HTMLDivElement>(null);
  useHandOver(rowRef);
  useWarmRoom(roomId, near && !selected);
  const pressRef = useRef<Press>(undefined);
  const goTo = useGoTo();
  const people = room.call?.participants ?? [];

  const handleContextMenu: MouseEventHandler<HTMLElement> = (evt) => {
    evt.preventDefault();
    setCords(getMouseEventCords(evt.nativeEvent));
  };
  const handlePress = (evt: MouseEvent) => {
    if (phone || !pressRef.current) {
      // The open room, as when one of its threads is left: at once. Until it is
      // drawn, what is typed goes to the thread. Another room is a link's work.
      if (!selected || evt.ctrlKey || evt.metaKey || evt.shiftKey || evt.altKey) return;
      evt.preventDefault();
      goTo(linkPath, { flushSync: true, ...(phone && roomIsOpen && { replace: true }) });
      return;
    }
    // A double click means the one thing it is made on: its first press opens the room.
    if (evt.detail > 1) return;
    evt.preventDefault();
    pressRef.current();
  };

  const picture = (
    <Avatar size="200" radii="400" aria-hidden>
      {showAvatar ? (
        <RoomAvatar
          roomId={roomId}
          src={roomAvatarMxc(room, direct)}
          person={chatPerson(room, direct)}
          alt=""
          renderFallback={() => (
            <Text as="span" size="H6">
              {nameInitials(name)}
            </Text>
          )}
        />
      ) : (
        <RoomIcon
          size="100"
          filled={!!unread}
          joinRule={room.joinRule}
          roomType={room.roomType}
          style={{ opacity: unread || selected ? undefined : config.opacity.P300 }}
        />
      )}
    </Avatar>
  );
  const told = [typing && 'Someone is typing', own && `Notifications: ${own}`].filter(Boolean);

  return (
    <>
      {/* Before the row: as it closes, it finds the button it was opened by still there. */}
      <NavMenu
        cords={cords}
        onClose={() => setCords(undefined)}
        width={200}
        position="Bottom"
        align={byPointer ? 'Start' : 'End'}
        offset={byPointer ? 0 : undefined}
        alignOffset={byPointer ? 0 : -5}
        menu={<RoomNavMenu roomId={roomId} requestClose={() => setCords(undefined)} />}
      />
      <NavItem
        ref={rowRef}
        highlight={!!unread}
        aria-selected={selected}
        data-room-id={roomId}
        data-hover={!!cords}
        onContextMenu={handleContextMenu}
        {...on}
      >
        {dragHandleRef && (
          <span ref={dragHandleRef} className={css.Handle} aria-hidden>
            {picture}
          </span>
        )}
        <NavLink
          to={linkPath}
          // On a phone the open room can be slid aside for the list: the next
          // one takes its place, so that Back still leads to the list.
          // Elsewhere the link decides: the address that is open is no new step.
          replace={(phone && roomIsOpen) || undefined}
          onClick={handlePress}
          aria-description={told.join('. ') || undefined}
        >
          <NavItemContent
            className={classNames(
              dragHandleRef && css.AfterHandle,
              showsOptions && css.BeforeOptions
            )}
          >
            <Box as="span" grow="Yes" alignItems="Center" gap="200" style={{ minWidth: 0 }}>
              {!dragHandleRef && picture}
              <Box as="span" grow="Yes" style={{ minWidth: 0 }}>
                <Text as="span" size="Inherit" priority={unread ? '500' : '300'} truncate>
                  {name}
                </Text>
                <UnreadWords>{unreadWords(unread)}</UnreadWords>
              </Box>
              {!showsOptions && (
                <>
                  {typing && (
                    <Badge
                      size="300"
                      radii="Pill"
                      variant="Secondary"
                      fill="Soft"
                      outlined
                      data-testid="room-typing"
                    >
                      <TypingIndicator size="300" disableAnimation />
                    </Badge>
                  )}
                  {unread && unread.total > 0 && (
                    <UnreadBadgeCenter>
                      <UnreadBadge highlight={unread.highlight > 0} count={unread.total} />
                    </UnreadBadgeCenter>
                  )}
                  {notificationMode !== 'default' && (
                    <Icon size="50" src={getRoomNotificationModeIcon(notificationMode)} />
                  )}
                </>
              )}
              {people.length > 0 && (
                <OngoingCall roomId={roomId} people={people} short={showsOptions} />
              )}
            </Box>
          </NavItemContent>
        </NavLink>
        {showsOptions && (
          <NavItemOptions>
            {selected && <ChatOption room={room} />}
            <IconButton
              type="button"
              size="300"
              radii="300"
              variant="Background"
              fill="None"
              aria-label="Room options"
              aria-pressed={!!cords}
              data-nav-keep-open
              onClick={(evt) => setCords(evt.currentTarget.getBoundingClientRect())}
            >
              <Icon size="50" src={Icons.VerticalDots} />
            </IconButton>
          </NavItemOptions>
        )}
      </NavItem>
      {selected && !phone && isCallRoom(room) && (
        <JoinPress room={room} direct={direct} pressRef={pressRef} />
      )}
    </>
  );
}

function KnownRoom({ roomId, ...props }: RoomNavItemProps) {
  const room = useRoomSummary(roomId);
  return room ? <RoomRow room={room} {...props} /> : null;
}

/** A room in a list. */
export const RoomNavItem = memo(KnownRoom);
