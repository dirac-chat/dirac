import React, {
  MouseEventHandler,
  ReactNode,
  RefObject,
  forwardRef,
  useCallback,
  useEffect,
  useState,
} from 'react';
import {
  Avatar,
  Badge,
  Box,
  Icon,
  IconButton,
  Icons,
  Text,
  Menu,
  MenuItem,
  config,
  toRem,
  Line,
  RectCords,
  Spinner,
} from 'folds';
import { useAtom, useAtomValue } from 'jotai';
import { useFocusWithin, useHover } from 'react-aria';
import { FocusTrap } from 'focus-trap-react';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../components/drawer/focusTrap';
import { NavItem, NavItemContent, NavItemOptions, NavLink } from '../../components/nav';
import {
  UnreadBadge,
  UnreadBadgeCenter,
  UnreadWords,
  unreadWords,
} from '../../components/unread-badge';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { nameInitials } from '../../utils/common';
import { useRoomUnread } from '../../state/hooks/unread';
import { roomToUnreadAtom } from '../../state/room/roomToUnread';
import { copyToClipboard } from '../../utils/dom';
import { copyRoomLinkWithVia } from '../../utils/copyRoomLink';
import { usePushNotice } from '../../hooks/useNotice';
import { UseStateProvider } from '../../components/UseStateProvider';
import { LeaveRoomPrompt } from '../../components/leave-room-prompt';
import { stopPropagation } from '../../utils/keyboard';
import { getMatrixToRoom } from '../../plugins/matrix-to';
import { isRoomAlias } from '../../utils/matrix';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useSelectedRoom } from '../../hooks/router/useSelectedRoom';
import {
  getRoomNotificationMode,
  getRoomNotificationModeIcon,
  RoomNotificationMode,
  shouldHideRoomActivityOutsideRoom,
  useRoomsNotificationPreferencesContext,
} from '../../hooks/useRoomsNotificationPreferences';
import { RoomMediaAutoLoadItem } from '../../components/RoomMediaAutoLoadItem';
import { RoomNotificationModeSwitcher } from '../../components/RoomNotificationSwitcher';
import { useOpenRoomSettings } from '../../state/hooks/roomSettings';
import { useSpaceIdOptionally } from '../../hooks/useSpaceRooms';
import { usePinnedRooms, usePinnedRoomsActions } from '../../hooks/usePinnedRooms';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { PopOut } from '../../components/popout';
import { useAccount, useCommand, useStreamItem } from '../../../backend/hooks';
import { TypingIndicator } from '../../components/typing-indicator';
import { useWarmRoom } from '../../hooks/useWarmRoom';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { RoomSummary } from '../../../backend/protocol.gen';
import { useRoomSummary, useRooms } from '../../hooks/useRooms';
import { useMarkAsRead } from '../../hooks/useMarkAsRead';
import { aliasOrRoomId, isCallRoom, roomAvatarMxc } from '../../state/rooms';
import { RoomSettingsPage } from '../../state/roomSettings';
import { useEncryptedSearchAvailability } from '../message-search/searchIndex';
import { useOwnPermissions, useRoomDetails } from '../../hooks/useRoomDetails';
import { InviteUserPrompt } from '../../components/invite-user-prompt';
import { StackedAvatar } from '../../components/stacked-avatar';
import { UserAvatar } from '../../components/user-avatar';
import { memberName, useMembersOf } from '../../hooks/useMembers';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { useCallEmbed, useCallStart } from '../../hooks/useCallEmbed';
import { useCallPreferencesAtom } from '../../state/hooks/callPreferences';
import { callChatAtom } from '../../state/callEmbed';
import { useLivekitSupport } from '../../hooks/useLivekitSupport';
import { useDesktopSettings } from '../../hooks/useDesktopSettings';
import { areCallsDisabled, webrtcMissing } from '../../utils/desktop';
import { StateEvent } from '../../../types/matrix/room';
import * as css from './styles.css';

/** Tells whether the account may join the room's calls, for the open room only. */
function CallPermission({
  roomId,
  onChange,
}: {
  roomId: string;
  onChange: (canCall: boolean) => void;
}) {
  const canCall = useOwnPermissions(useRoomDetails(roomId)).stateEvent(
    StateEvent.GroupCallMemberPrefix
  );
  useEffect(() => {
    onChange(canCall);
  }, [canCall, onChange]);
  return null;
}

type RoomNavItemMenuProps = {
  room: RoomSummary;
  requestClose: () => void;
};
const RoomNavItemMenu = forwardRef<HTMLDivElement, RoomNavItemMenuProps>(
  ({ room, requestClose }, ref) => {
    const rooms = useRooms();
    const command = useCommand();
    const markAsRead = useMarkAsRead();
    const unread = useRoomUnread(room.roomId, roomToUnreadAtom);
    const notificationPreferences = useRoomsNotificationPreferencesContext();
    const notificationMode = getRoomNotificationMode(notificationPreferences, room.roomId);
    // The menu is only there while it is open: the room's power levels are
    // read for that long.
    const permissions = useOwnPermissions(useRoomDetails(room.roomId));
    const canInvite = permissions.action('invite');
    const [invitePrompt, setInvitePrompt] = useState(false);

    const pinnedRooms = usePinnedRooms();
    const { pinRoom, unpinRoom } = usePinnedRoomsActions();
    const pinned = pinnedRooms.has(room.roomId);
    const [pinState, togglePin] = useAsyncCallback<void, Error, []>(
      useCallback(async () => {
        if (pinned) {
          await unpinRoom(room.roomId);
          return;
        }

        await pinRoom(room.roomId);
      }, [pinned, pinRoom, room.roomId, unpinRoom])
    );

    const handleMarkAsRead = () => {
      markAsRead(room.roomId);
      requestClose();
    };

    const openSettings = useOpenRoomSettings();
    const spaceId = useSpaceIdOptionally();
    const handleOpenSettings = () => {
      openSettings(room.roomId, spaceId ?? undefined);
      requestClose();
    };
    const { encryptedSearchEnabled, unavailableReason: searchUnavailable } =
      useEncryptedSearchAvailability();

    const handleInvite = () => {
      setInvitePrompt(true);
    };

    const pushNotice = usePushNotice();
    // Within the click, as in v1.9.3: a browser may refuse a later write. A
    // link by room ID only works with servers to reach the room through, so
    // the clipboard gets it once they are looked up, never without them.
    const handleCopyLink = () => {
      const roomIdOrAlias = aliasOrRoomId(rooms, room.roomId);
      const copied = isRoomAlias(roomIdOrAlias)
        ? copyToClipboard(getMatrixToRoom(roomIdOrAlias))
        : copyRoomLinkWithVia(roomIdOrAlias, command('room.via', { roomId: room.roomId }));
      copied.then((done) => {
        if (!done) pushNotice('Could not copy the link to the room.', 'error');
      });
      requestClose();
    };

    return (
      <Menu ref={ref} style={{ maxWidth: toRem(160), width: '100vw' }}>
        {invitePrompt && (
          <InviteUserPrompt roomId={room.roomId} requestClose={() => setInvitePrompt(false)} />
        )}
        <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
          <MenuItem
            onClick={handleMarkAsRead}
            size="300"
            after={<Icon size="100" src={Icons.CheckTwice} />}
            radii="300"
            disabled={!unread}
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              Mark as Read
            </Text>
          </MenuItem>
          <RoomNotificationModeSwitcher roomId={room.roomId}>
            {(handleOpen, opened) => (
              <MenuItem
                size="300"
                after={<Icon size="100" src={getRoomNotificationModeIcon(notificationMode)} />}
                radii="300"
                aria-pressed={opened}
                onClick={handleOpen}
              >
                <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
                  Notifications
                </Text>
              </MenuItem>
            )}
          </RoomNotificationModeSwitcher>
          <RoomMediaAutoLoadItem roomId={room.roomId} onClose={requestClose} />
          {room.encrypted && encryptedSearchEnabled && (
            <MenuItem
              onClick={() => {
                openSettings(room.roomId, undefined, RoomSettingsPage.SearchIndexPage);
                requestClose();
              }}
              size="300"
              after={<Icon size="100" src={searchUnavailable ? Icons.Warning : Icons.Search} />}
              radii="300"
            >
              <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
                {searchUnavailable ? 'Search Index Unavailable' : 'Search Index'}
              </Text>
            </MenuItem>
          )}
        </Box>
        <Line variant="Surface" size="300" />
        <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
          <MenuItem
            onClick={pinState.status === AsyncStatus.Loading ? undefined : () => togglePin()}
            size="300"
            after={
              pinState.status === AsyncStatus.Loading ? (
                <Spinner size="100" variant="Secondary" />
              ) : (
                <Icon size="100" src={Icons.Pin} filled={pinned} />
              )
            }
            radii="300"
            aria-disabled={pinState.status === AsyncStatus.Loading}
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              {pinned ? 'Unpin Room' : 'Pin Room'}
            </Text>
          </MenuItem>
          <MenuItem
            onClick={handleInvite}
            variant="Primary"
            fill="None"
            size="300"
            after={<Icon size="100" src={Icons.UserPlus} />}
            radii="300"
            aria-pressed={invitePrompt}
            disabled={!canInvite}
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              Invite
            </Text>
          </MenuItem>
          <MenuItem
            onClick={handleCopyLink}
            size="300"
            after={<Icon size="100" src={Icons.Link} />}
            radii="300"
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              Copy Link
            </Text>
          </MenuItem>
          <MenuItem
            onClick={handleOpenSettings}
            size="300"
            after={<Icon size="100" src={Icons.Setting} />}
            radii="300"
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              Room Settings
            </Text>
          </MenuItem>
        </Box>
        <Line variant="Surface" size="300" />
        <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
          <UseStateProvider initial={false}>
            {(promptLeave, setPromptLeave) => (
              <>
                <MenuItem
                  onClick={() => setPromptLeave(true)}
                  variant="Critical"
                  fill="None"
                  size="300"
                  after={<Icon size="100" src={Icons.ArrowGoLeft} />}
                  radii="300"
                  aria-pressed={promptLeave}
                >
                  <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
                    Leave Room
                  </Text>
                </MenuItem>
                {promptLeave && (
                  <LeaveRoomPrompt
                    roomId={room.roomId}
                    onDone={requestClose}
                    onCancel={() => setPromptLeave(false)}
                  />
                )}
              </>
            )}
          </UseStateProvider>
        </Box>
      </Menu>
    );
  }
);

const CALL_MEMBER_AVATAR_LIMIT = 3;

/** Who is in the room's call: a few faces and how many there are. */
function CallActivity({
  roomId,
  participants,
  compact,
}: {
  roomId: string;
  participants: string[];
  compact: boolean;
}) {
  const mediaUrl = useMediaUrl();
  const visible = participants.slice(0, CALL_MEMBER_AVATAR_LIMIT);
  const lookup = useMembersOf(roomId, visible);
  return (
    <Box as="span" className={css.CallActivity}>
      <Box as="span" className={css.CallAvatarStack}>
        {visible.map((userId) => {
          const member = lookup(userId);
          const name = memberName(member, userId);
          return (
            <StackedAvatar key={userId} size="200" variant="Background" radii="Pill" title={name}>
              <UserAvatar
                userId={userId}
                src={mediaUrl(member?.avatarUrl, 48)}
                alt={name}
                renderFallback={() => <Icon size="50" src={Icons.User} filled />}
              />
            </StackedAvatar>
          );
        })}
      </Box>
      <Badge className={css.CallCount} variant="Critical" fill="Solid" size="400">
        <Text as="span" size="L400" truncate>
          {compact ? participants.length : `${participants.length} Live`}
        </Text>
      </Badge>
    </Box>
  );
}

function CallChatToggle() {
  const [chat, setChat] = useAtom(callChatAtom);

  return (
    <IconButton
      onClick={() => setChat(!chat)}
      aria-pressed={chat}
      aria-label="Toggle Chat"
      variant="Background"
      fill="None"
      size="300"
      radii="300"
    >
      <Icon size="50" src={Icons.Message} filled={chat} />
    </IconButton>
  );
}

type RoomNavItemProps = {
  roomId: string;
  selected: boolean;
  linkPath: string;
  notificationMode?: RoomNotificationMode;
  showAvatar?: boolean;
  direct?: boolean;
  itemOptions?: ReactNode;
  dragHandleRef?: RefObject<HTMLElement | null>;
};

function RoomNavRow({
  room,
  selected,
  showAvatar,
  direct,
  notificationMode,
  linkPath,
  itemOptions,
  dragHandleRef,
}: Omit<RoomNavItemProps, 'roomId'> & { room: RoomSummary }) {
  const screenSize = useScreenSizeContext();
  const selectedRoomId = useSelectedRoom();
  // On mobile the room list is reached two ways: navigating to an index route
  // (no room open) or swiping the open room aside (the room stays routed). In
  // the latter case pushing the next room would make the back gesture land on
  // the previous room instead of the list. Replacing history when a room is
  // already open keeps "back" returning to the list either way.
  const replaceHistory = screenSize === ScreenSize.Mobile && selectedRoomId !== undefined;
  const [hover, setHover] = useState(false);
  const { hoverProps } = useHover({ onHoverChange: setHover });
  const { focusWithinProps } = useFocusWithin({ onFocusWithinChange: setHover });
  // A room under the pointer or the focus is likely to be opened next.
  useWarmRoom(room.roomId, hover && !selected);
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const unread = useRoomUnread(room.roomId, roomToUnreadAtom);

  const handleContextMenu: MouseEventHandler<HTMLElement> = (evt) => {
    evt.preventDefault();
    setMenuAnchor({
      x: evt.clientX,
      y: evt.clientY,
      width: 0,
      height: 0,
    });
  };

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuAnchor(evt.currentTarget.getBoundingClientRect());
  };
  const handleDragHandleClick: MouseEventHandler<HTMLElement> = (evt) => {
    evt.preventDefault();
    evt.stopPropagation();
  };

  const optionsVisible = hover || !!menuAnchor;
  const account = useAccount();
  const typing = useStreamItem('typingRooms', {}, account, room.roomId);
  // "Hide Typing & Read Receipts" hides who is typing here too.
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
  const hideRoomActivity = shouldHideRoomActivityOutsideRoom(notificationMode) || hideActivity;

  const callRoom = isCallRoom(room);
  const participants = room.call?.participants ?? [];
  const startCall = useCallStart(direct);
  const callEmbed = useCallEmbed();
  const callPref = useAtomValue(useCallPreferencesAtom());
  const livekitSupported = useLivekitSupport();
  const desktopSettings = useDesktopSettings();
  const callsDisabled = desktopSettings ? desktopSettings.callsDisabled : areCallsDisabled();
  // Joining writes the account's call membership: only with the level for it.
  const [canCall, setCanCall] = useState(false);
  // A call room's row, clicked again once the room is open, joins its call. Not on a phone:
  // there the list lies over the open room, and its row is the way back to it.
  const handleStartCall: MouseEventHandler<HTMLAnchorElement> = (evt) => {
    if (screenSize === ScreenSize.Mobile) return;
    // Falls through to plain navigation; the call view then says why there
    // is no call instead of silently doing nothing.
    if (callsDisabled || webrtcMissing()) return;
    if (!canCall) return;
    if (!livekitSupported && participants.length === 0) return;
    if (callEmbed) return;
    // This device is in the call from another window.
    if (room.call?.mine) return;
    if (selected) {
      evt.preventDefault();
      startCall(room.roomId, participants.length > 0, callPref);
    }
  };

  const avatarNode = (
    <Avatar size="200" radii="400" aria-hidden>
      {showAvatar ? (
        <RoomAvatar
          roomId={room.roomId}
          src={roomAvatarMxc(room, direct)}
          alt={room.name}
          renderFallback={() => (
            <Text as="span" size="H6">
              {nameInitials(room.name)}
            </Text>
          )}
        />
      ) : (
        <RoomIcon
          style={{
            cursor: dragHandleRef ? 'grab' : undefined,
            opacity: unread || selected ? undefined : config.opacity.P300,
          }}
          filled={!!unread}
          size="100"
          joinRule={room.joinRule}
          roomType={room.roomType}
        />
      )}
    </Avatar>
  );
  const contentNode = (
    <Box as="span" grow="Yes" alignItems="Center" gap="200" style={{ minWidth: 0 }}>
      {!dragHandleRef && <Box shrink="No">{avatarNode}</Box>}
      <Box as="span" grow="Yes" style={{ minWidth: 0 }}>
        <Text priority={unread ? '500' : '300'} as="span" size="Inherit" truncate>
          {room.name}
        </Text>
        {/* Here, not on the count: that gives way to the buttons under the focus. */}
        <UnreadWords>{unreadWords(unread)}</UnreadWords>
      </Box>
      {!optionsVisible && !hideRoomActivity && !unread && !selected && !!typing && (
        <Badge
          size="300"
          variant="Secondary"
          fill="Soft"
          radii="Pill"
          outlined
          data-testid="room-typing"
        >
          <TypingIndicator size="300" disableAnimation />
        </Badge>
      )}
      {/* An unread row is marked by its bold name and heavier icon; only a count is shown. */}
      {!optionsVisible && unread && unread.total > 0 && (
        <UnreadBadgeCenter>
          <UnreadBadge highlight={unread.highlight > 0} count={unread.total} />
        </UnreadBadgeCenter>
      )}
      {!optionsVisible && notificationMode !== RoomNotificationMode.Default && (
        <Icon size="50" src={getRoomNotificationModeIcon(notificationMode)} />
      )}
      {participants.length > 0 && (
        <CallActivity roomId={room.roomId} participants={participants} compact={optionsVisible} />
      )}
    </Box>
  );
  const navItemContentStyle = optionsVisible ? { paddingRight: config.space.S100 } : undefined;

  return (
    <NavItem
      variant="Background"
      radii="400"
      highlight={unread !== undefined}
      aria-selected={selected}
      data-hover={!!menuAnchor}
      data-room-id={room.roomId}
      onContextMenu={handleContextMenu}
      {...hoverProps}
      {...focusWithinProps}
    >
      {dragHandleRef ? (
        <Box
          as="span"
          grow="Yes"
          alignItems="Center"
          gap="200"
          style={{ minWidth: 0, paddingLeft: config.space.S200 }}
        >
          <Box
            as="span"
            ref={dragHandleRef}
            shrink="No"
            style={{ cursor: 'grab' }}
            onClick={handleDragHandleClick}
          >
            {avatarNode}
          </Box>
          <NavLink
            to={linkPath}
            replace={replaceHistory}
            onClick={callRoom ? handleStartCall : undefined}
          >
            <NavItemContent style={{ paddingLeft: 0, ...navItemContentStyle }}>
              {contentNode}
            </NavItemContent>
          </NavLink>
        </Box>
      ) : (
        <NavLink
          to={linkPath}
          replace={replaceHistory}
          onClick={callRoom ? handleStartCall : undefined}
        >
          <NavItemContent style={navItemContentStyle}>{contentNode}</NavItemContent>
        </NavLink>
      )}
      {callRoom && selected && <CallPermission roomId={room.roomId} onChange={setCanCall} />}
      {(itemOptions || optionsVisible) && (
        <NavItemOptions>
          {itemOptions}
          {optionsVisible && selected && (callEmbed?.roomId === room.roomId || callRoom) && (
            <CallChatToggle />
          )}
          {optionsVisible && (
            <PopOut
              anchor={menuAnchor}
              offset={menuAnchor?.width === 0 ? 0 : undefined}
              alignOffset={menuAnchor?.width === 0 ? 0 : -5}
              position="Bottom"
              align={menuAnchor?.width === 0 ? 'Start' : 'End'}
              content={
                <FocusTrap
                  focusTrapOptions={{
                    initialFocus: false,
                    returnFocusOnDeactivate: false,
                    onDeactivate: () => setMenuAnchor(undefined),
                    clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
                    allowOutsideClick: drawerAwareAllowOutsideClick,
                    isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
                    isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
                    escapeDeactivates: stopPropagation,
                  }}
                >
                  <RoomNavItemMenu room={room} requestClose={() => setMenuAnchor(undefined)} />
                </FocusTrap>
              }
            >
              <IconButton
                onClick={handleOpenMenu}
                aria-pressed={!!menuAnchor}
                aria-label="Room options"
                variant="Background"
                fill="None"
                size="300"
                radii="300"
                data-nav-keep-open
              >
                <Icon size="50" src={Icons.VerticalDots} />
              </IconButton>
            </PopOut>
          )}
        </NavItemOptions>
      )}
    </NavItem>
  );
}

/** One room in a room list. It follows the room: a rename shows at once. */
export function RoomNavItem({ roomId, ...props }: RoomNavItemProps) {
  const room = useRoomSummary(roomId);
  if (!room) return null;
  return <RoomNavRow room={room} {...props} />;
}
