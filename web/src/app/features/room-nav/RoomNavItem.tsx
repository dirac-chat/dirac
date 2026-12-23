import React, {
  FocusEvent,
  MouseEvent,
  MouseEventHandler,
  PointerEvent,
  RefObject,
  memo,
  useEffect,
  useRef,
  useState,
} from 'react';
import { Avatar, Badge, Box, Icon, IconButton, Icons, RectCords, Text } from 'folds';
import { useAccount, useStreamItem } from '../../../backend/hooks';
import type { RoomSummary } from '../../../backend/protocol.gen';
import { StateEvent } from '../../../types/matrix/room';
import { NavItem, NavItemContent, NavItemOptions, NavLink, NavMenu } from '../../components/nav';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { StackedAvatar } from '../../components/stacked-avatar';
import { TypingIndicator } from '../../components/typing-indicator';
import { UnreadBadge, UnreadWords, unreadWords } from '../../components/unread-badge';
import { UserAvatar } from '../../components/user-avatar';
import { useCallEmbed, useCallStart } from '../../hooks/useCallEmbed';
import { useDesktopSettings } from '../../hooks/useDesktopSettings';
import { useLivekitSupport } from '../../hooks/useLivekitSupport';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { useMembersOf } from '../../hooks/useMembers';
import { useRoomNotificationOverride } from '../../hooks/useNotificationSettings';
import { useMenuInDrawer } from '../../hooks/usePointerInput';
import { useOwnPermissions, useRoomDetails } from '../../hooks/useRoomDetails';
import {
  RoomNotificationMode,
  getRoomNotificationModeIcon,
} from '../../hooks/useRoomsNotificationPreferences';
import { useRoomSummary } from '../../hooks/useRooms';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useWarmRoom } from '../../hooks/useWarmRoom';
import { useCallPreferences } from '../../state/hooks/callPreferences';
import { useRoomUnread } from '../../state/hooks/unread';
import { useSetting } from '../../state/preferences';
import { roomToUnreadAtom } from '../../state/room/roomToUnread';
import { isCallRoom, roomAvatarMxc } from '../../state/rooms';
import { nameInitials } from '../../utils/common';
import { areCallsDisabled, callsLeftOut, webrtcMissing } from '../../utils/desktop';
import { getMouseEventCords } from '../../utils/dom';
import { pointerInput } from '../../utils/pointerInput';
import { ownWords } from '../preferences/levels';
import { RoomNavMenu } from './RoomNavMenu';
import * as css from './RoomNavItem.css';

/** Up to three of those who are in the room's call. */
function CallFaces({ roomId, participants }: { roomId: string; participants: string[] }) {
  const mediaUrl = useMediaUrl();
  const faces = participants.slice(0, 3);
  const memberOf = useMembersOf(roomId, faces);

  return (
    <Box as="span" shrink="No" aria-hidden>
      {faces.map((userId) => (
        <StackedAvatar key={userId} size="200" radii="Pill" variant="Background">
          <UserAvatar
            userId={userId}
            src={mediaUrl(memberOf(userId)?.avatarUrl, 96)}
            alt=""
            renderFallback={() => <Icon size="50" src={Icons.User} filled />}
          />
        </StackedAvatar>
      ))}
    </Box>
  );
}

/**
 * Whether the pointer or the focus is on a row, and whether it shows its
 * options for that: not where a finger points, which opens them by a long
 * press.
 */
const useNear = (menuOpen: boolean) => {
  const [pointed, setPointed] = useState(false);
  const [focused, setFocused] = useState(false);
  const inSheet = useMenuInDrawer(menuOpen);

  return {
    near: pointed || focused,
    showsOptions: pointed || focused || (menuOpen && !inSheet),
    on: {
      onPointerEnter: (evt: PointerEvent) => setPointed(evt.pointerType !== 'touch'),
      onPointerLeave: () => setPointed(false),
      onFocus: (evt: FocusEvent) =>
        setFocused(pointerInput() !== 'touch' && evt.target.matches(':focus-visible')),
      onBlur: (evt: FocusEvent) => {
        // From the link to the options the row keeps it.
        if (!evt.currentTarget.contains(evt.relatedTarget)) setFocused(false);
      },
    },
  };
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
  const canJoin =
    canCall &&
    !inCallHere &&
    !call?.mine &&
    !callsDisabled &&
    !callsLeftOut() &&
    !webrtcMissing() &&
    (livekitSupported || call !== undefined);

  useEffect(() => {
    const press = pressRef;
    press.current = canJoin
      ? () => startCall(roomId, call !== undefined, { microphone, video, sound })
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
  roomId,
  selected,
  linkPath,
  notificationMode = 'default',
  showAvatar = false,
  direct = false,
  dragHandleRef,
}: RoomNavItemProps) {
  const room = useRoomSummary(roomId);
  const unread = useRoomUnread(roomId, roomToUnreadAtom);
  const own = ownWords(useRoomNotificationOverride(roomId));
  const mediaUrl = useMediaUrl();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const [activity] = useSetting('activity');
  const typers = useStreamItem('typingRooms', {}, useAccount(), roomId)?.userIds.length ?? 0;
  const typing = typers > 0 && activity && !unread && !selected && notificationMode !== 'muted';

  const [cords, setCords] = useState<RectCords>();
  const { near, showsOptions, on } = useNear(!!cords);
  useWarmRoom(roomId, near && !selected);
  const linkRef = useRef<HTMLAnchorElement>(null);
  const pressRef = useRef<Press>(undefined);

  if (!room) return null;
  const { name } = room;
  const people = room.call?.participants;

  const handleContextMenu: MouseEventHandler<HTMLElement> = (evt) => {
    evt.preventDefault();
    setCords(getMouseEventCords(evt.nativeEvent));
  };
  const handlePress = (evt: MouseEvent) => {
    if (phone || !pressRef.current) return;
    evt.preventDefault();
    pressRef.current();
  };

  const picture = (
    <Avatar size="200" radii="400" aria-hidden>
      {showAvatar ? (
        <RoomAvatar
          roomId={roomId}
          src={mediaUrl(roomAvatarMxc(room, direct), 96)}
          alt=""
          renderFallback={() => (
            <Text as="span" size="H6">
              {nameInitials(name)}
            </Text>
          )}
        />
      ) : (
        <RoomIcon size="100" filled={!!unread} joinRule={room.joinRule} roomType={room.roomType} />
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
        position="Bottom"
        align="Start"
        offset={4}
        menu={<RoomNavMenu roomId={roomId} requestClose={() => setCords(undefined)} />}
      />
      <NavItem
        highlight={!!unread}
        aria-selected={selected}
        data-room-id={roomId}
        data-hover={!!cords}
        onContextMenu={handleContextMenu}
        {...on}
      >
        {dragHandleRef && (
          <span
            ref={dragHandleRef}
            className={css.Handle}
            onClick={() => linkRef.current?.click()}
            aria-hidden
          >
            {picture}
          </span>
        )}
        <NavLink
          ref={linkRef}
          to={linkPath}
          draggable={!dragHandleRef}
          onClick={handlePress}
          aria-description={told.join('. ') || undefined}
        >
          <NavItemContent>
            <Box as="span" grow="Yes" alignItems="Center" gap="200" style={{ minWidth: 0 }}>
              {!dragHandleRef && picture}
              <Box as="span" grow="Yes" style={{ minWidth: 0 }}>
                <Text as="span" size="Inherit" priority={unread ? '500' : '300'} truncate>
                  {name}
                </Text>
              </Box>
              <UnreadWords>{unreadWords(unread)}</UnreadWords>
              {!showsOptions && (
                <span className={css.Aside}>
                  {typing && <TypingIndicator size="300" data-testid="room-typing" />}
                  {unread && unread.total > 0 && (
                    <UnreadBadge highlight={unread.highlight > 0} count={unread.total} />
                  )}
                  {notificationMode !== 'default' && (
                    <Icon size="50" src={getRoomNotificationModeIcon(notificationMode)} />
                  )}
                  {people && <CallFaces roomId={roomId} participants={people} />}
                </span>
              )}
              {people && (
                <Badge variant="Critical" fill="Solid" size="400">
                  <Text as="span" size="L400" truncate>
                    {people.length} Live
                  </Text>
                </Badge>
              )}
            </Box>
          </NavItemContent>
        </NavLink>
        {showsOptions && (
          <NavItemOptions data-nav-keep-open>
            <IconButton
              type="button"
              size="300"
              radii="300"
              variant="Background"
              fill="None"
              aria-label="Room options"
              aria-pressed={!!cords}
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

/** A room in a list. */
export const RoomNavItem = memo(RoomRow);
