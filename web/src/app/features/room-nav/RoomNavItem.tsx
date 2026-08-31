import React, {
  MouseEventHandler,
  ReactNode,
  RefObject,
  forwardRef,
  useCallback,
  useMemo,
  useState,
} from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { Room } from 'matrix-js-sdk';
import {
  Avatar,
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
  Badge,
  Spinner,
} from 'folds';
import { useFocusWithin, useHover } from 'react-aria';
import FocusTrap from 'focus-trap-react';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../components/drawer/focusTrap';
import { NavItem, NavItemContent, NavItemOptions, NavLink } from '../../components/nav';
import { StackedAvatar } from '../../components/stacked-avatar';
import { UnreadBadge, UnreadBadgeCenter } from '../../components/unread-badge';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import {
  getDirectRoomAvatarUrl,
  getMemberAvatarMxc,
  getMemberDisplayName,
  getRoomAvatarUrl,
} from '../../utils/room';
import { nameInitials } from '../../utils/common';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useRoomUnread } from '../../state/hooks/unread';
import { roomToUnreadAtom } from '../../state/room/roomToUnread';
import { usePowerLevels } from '../../hooks/usePowerLevels';
import { copyToClipboard } from '../../utils/dom';
import { markAsRead } from '../../utils/notifications';
import { UseStateProvider } from '../../components/UseStateProvider';
import { LeaveRoomPrompt } from '../../components/leave-room-prompt';
import { useRoomTypingMember } from '../../hooks/useRoomTypingMembers';
import { TypingIndicator } from '../../components/typing-indicator';
import { stopPropagation } from '../../utils/keyboard';
import { getMatrixToRoom } from '../../plugins/matrix-to';
import {
  getCanonicalAliasOrRoomId,
  getMxIdLocalPart,
  isRoomAlias,
  mxcUrlToHttp,
} from '../../utils/matrix';
import { getViaServers } from '../../plugins/via-servers';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useSelectedRoom } from '../../hooks/router/useSelectedRoom';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { useOpenRoomSettings } from '../../state/hooks/roomSettings';
import { RoomSettingsPage } from '../../state/roomSettings';
import { useSpaceOptionally } from '../../hooks/useSpace';
import {
  getRoomNotificationModeIcon,
  RoomNotificationMode,
  shouldShowRoomNotificationBadge,
  shouldHideRoomActivityOutsideRoom,
  useRoomsNotificationPreferencesContext,
} from '../../hooks/useRoomsNotificationPreferences';
import { RoomNotificationModeSwitcher } from '../../components/RoomNotificationSwitcher';
import { RoomMediaAutoLoadItem } from '../../components/RoomMediaAutoLoadItem';
import { useRoomCreators } from '../../hooks/useRoomCreators';
import { useRoomPermissions } from '../../hooks/useRoomPermissions';
import { InviteUserPrompt } from '../../components/invite-user-prompt';
import { usePinnedRooms, usePinnedRoomsActions } from '../../hooks/usePinnedRooms';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useEncryptedSearchAvailability } from '../message-index/useEncryptedSearchAvailability';
import { useCallMembers, useOptionalCallSession } from '../../hooks/useCall';
import { useCallEmbed, useCallStart } from '../../hooks/useCallEmbed';
import { callChatAtom } from '../../state/callEmbed';
import { useCallPreferencesAtom } from '../../state/hooks/callPreferences';
import { useAutoDiscoveryInfo } from '../../hooks/useAutoDiscoveryInfo';
import { livekitSupport } from '../../hooks/useLivekitSupport';
import { areCallsDisabled } from '../../utils/desktop';
import { UserAvatar } from '../../components/user-avatar';
import * as css from './styles.css';
import { PopOut } from '../../components/popout';

const CALL_MEMBER_AVATAR_LIMIT = 3;

type CallParticipant = {
  userId: string;
  name: string;
  avatarUrl?: string;
};

type RoomNavItemMenuProps = {
  room: Room;
  requestClose: () => void;
  notificationMode?: RoomNotificationMode;
};
const RoomNavItemMenu = forwardRef<HTMLDivElement, RoomNavItemMenuProps>(
  ({ room, requestClose, notificationMode }, ref) => {
    const mx = useMatrixClient();
    const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
    const [encryptedSearchIndex] = useSetting(settingsAtom, 'encryptedSearchIndex');
    const { unavailableReason: encryptedSearchUnavailableReason } =
      useEncryptedSearchAvailability();
    const unread = useRoomUnread(room.roomId, roomToUnreadAtom);
    const powerLevels = usePowerLevels(room);
    const creators = useRoomCreators(room);

    const permissions = useRoomPermissions(creators, powerLevels);
    const canInvite = permissions.action('invite', mx.getSafeUserId());
    const openRoomSettings = useOpenRoomSettings();
    const space = useSpaceOptionally();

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

    const isEncrypted = room.hasEncryptionStateEvent();

    const handleMarkAsRead = () => {
      markAsRead(mx, room.roomId, hideActivity, { clearThreads: true });
      requestClose();
    };

    const handleInvite = () => {
      setInvitePrompt(true);
    };

    const handleCopyLink = () => {
      const roomIdOrAlias = getCanonicalAliasOrRoomId(mx, room.roomId);
      const viaServers = isRoomAlias(roomIdOrAlias) ? undefined : getViaServers(room);
      copyToClipboard(getMatrixToRoom(roomIdOrAlias, viaServers));
      requestClose();
    };

    const handleRoomSettings = () => {
      openRoomSettings(room.roomId, space?.roomId);
      requestClose();
    };

    return (
      <Menu ref={ref} style={{ maxWidth: toRem(160), width: '100vw' }}>
        {invitePrompt && room && (
          <InviteUserPrompt room={room} requestClose={() => setInvitePrompt(false)} />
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
            {(handleOpen, opened, changing) => (
              <MenuItem
                size="300"
                after={
                  changing ? (
                    <Spinner size="100" variant="Secondary" />
                  ) : (
                    <Icon size="100" src={getRoomNotificationModeIcon(notificationMode)} />
                  )
                }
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
          {isEncrypted && encryptedSearchIndex && (
            <MenuItem
              onClick={() => {
                openRoomSettings(room.roomId, space?.roomId, RoomSettingsPage.SearchIndexPage);
                requestClose();
              }}
              size="300"
              after={
                <Icon
                  size="100"
                  src={encryptedSearchUnavailableReason ? Icons.Warning : Icons.Search}
                />
              }
              radii="300"
            >
              <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
                {encryptedSearchUnavailableReason ? 'Search Index Unavailable' : 'Search Index'}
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
            onClick={handleRoomSettings}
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
  room: Room;
  selected: boolean;
  linkPath: string;
  notificationMode?: RoomNotificationMode;
  showAvatar?: boolean;
  direct?: boolean;
  itemOptions?: ReactNode;
  dragHandleRef?: RefObject<HTMLElement>;
};
export function RoomNavItem({
  room,
  selected,
  showAvatar,
  direct,
  notificationMode,
  linkPath,
  itemOptions,
  dragHandleRef,
}: RoomNavItemProps) {
  const mx = useMatrixClient();
  const useAuthentication = useMediaAuthentication();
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
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const unread = useRoomUnread(room.roomId, roomToUnreadAtom);
  const notificationPreferences = useRoomsNotificationPreferencesContext();
  const typingMember = useRoomTypingMember(room.roomId).filter(
    (receipt) => receipt.userId !== mx.getUserId()
  );
  const hideRoomActivity = shouldHideRoomActivityOutsideRoom(notificationMode);
  const showNotificationBadge = shouldShowRoomNotificationBadge(
    notificationPreferences,
    room.roomId,
    unread
  );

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
  const callRoom = room.isCallRoom();
  const callSession = useOptionalCallSession(room, callRoom);
  const callMembers = useCallMembers(room, callSession);
  const startCall = useCallStart(direct);
  const callEmbed = useCallEmbed();
  const callPref = useAtomValue(useCallPreferencesAtom());
  const autoDiscoveryInfo = useAutoDiscoveryInfo();
  const callParticipants = useMemo<CallParticipant[]>(() => {
    if (!callRoom || callMembers.length === 0) return [];

    const seen = new Set<string>();

    return callMembers.reduce<CallParticipant[]>((acc, member) => {
      const userId = member.sender;
      if (!userId || seen.has(userId)) return acc;

      seen.add(userId);

      const name = getMemberDisplayName(room, userId) ?? getMxIdLocalPart(userId) ?? userId;
      const avatarMxc = getMemberAvatarMxc(room, userId);
      const avatarUrl = avatarMxc
        ? mxcUrlToHttp(mx, avatarMxc, useAuthentication, 48, 48) ?? undefined
        : undefined;

      acc.push({ userId, name, avatarUrl });
      return acc;
    }, []);
  }, [callMembers, callRoom, mx, room, useAuthentication]);
  const visibleCallParticipants = callParticipants.slice(0, CALL_MEMBER_AVATAR_LIMIT);
  const callParticipantCount = callParticipants.length;

  const handleStartCall: MouseEventHandler<HTMLAnchorElement> = (evt) => {
    // Falls through to plain navigation; the call view then explains that
    // calls are disabled instead of silently doing nothing.
    if (areCallsDisabled()) {
      return;
    }
    if (!livekitSupport(autoDiscoveryInfo) && callMembers.length === 0) {
      return;
    }
    if (callEmbed) {
      return;
    }
    if (selected) {
      evt.preventDefault();
      startCall(room, callPref);
    }
  };
  const avatarNode = (
    <Avatar size="200" radii="400">
      {showAvatar ? (
        <RoomAvatar
          roomId={room.roomId}
          src={
            direct
              ? getDirectRoomAvatarUrl(mx, room, 96, useAuthentication)
              : getRoomAvatarUrl(mx, room, 96, useAuthentication)
          }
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
            opacity: unread ? config.opacity.P500 : config.opacity.P300,
          }}
          filled={selected}
          size="100"
          joinRule={room.getJoinRule()}
          roomType={room.getType()}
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
      </Box>
      {!optionsVisible && !hideRoomActivity && !unread && !selected && typingMember.length > 0 && (
        <Badge size="300" variant="Secondary" fill="Soft" radii="Pill" outlined>
          <TypingIndicator size="300" disableAnimation />
        </Badge>
      )}
      {!optionsVisible && unread && (
        <UnreadBadgeCenter>
          <UnreadBadge
            highlight={unread.highlight > 0 && showNotificationBadge}
            count={showNotificationBadge ? unread.total : 0}
          />
        </UnreadBadgeCenter>
      )}
      {!optionsVisible && notificationMode !== RoomNotificationMode.Default && (
        <Icon size="50" src={getRoomNotificationModeIcon(notificationMode)} />
      )}
      {callParticipantCount > 0 && (
        <Box as="span" className={css.CallActivity}>
          <Box as="span" className={css.CallAvatarStack}>
            {visibleCallParticipants.map((participant) => (
              <StackedAvatar
                key={participant.userId}
                size="200"
                variant="Background"
                radii="Pill"
                title={participant.name}
              >
                <UserAvatar
                  userId={participant.userId}
                  src={participant.avatarUrl}
                  alt={participant.name}
                  renderFallback={() => <Icon size="50" src={Icons.User} filled />}
                />
              </StackedAvatar>
            ))}
          </Box>
          <Badge className={css.CallCount} variant="Critical" fill="Solid" size="400">
            <Text as="span" size="L400" truncate>
              {optionsVisible ? callParticipantCount : `${callParticipantCount} Live`}
            </Text>
          </Badge>
        </Box>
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
      {(itemOptions || optionsVisible) && (
        <NavItemOptions>
          {itemOptions}
          {optionsVisible && (
            <>
              {selected && (callEmbed?.roomId === room.roomId || callRoom) && <CallChatToggle />}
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
                    <RoomNavItemMenu
                      room={room}
                      requestClose={() => setMenuAnchor(undefined)}
                      notificationMode={notificationMode}
                    />
                  </FocusTrap>
                }
              >
                <IconButton
                  onClick={handleOpenMenu}
                  aria-pressed={!!menuAnchor}
                  variant="Background"
                  fill="None"
                  size="300"
                  radii="300"
                  data-nav-keep-open
                >
                  <Icon size="50" src={Icons.VerticalDots} />
                </IconButton>
              </PopOut>
            </>
          )}
        </NavItemOptions>
      )}
    </NavItem>
  );
}
