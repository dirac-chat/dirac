import React, {
  MouseEventHandler,
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { FocusTrap } from 'focus-trap-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAtom } from 'jotai';
import {
  Box,
  Avatar,
  Badge,
  Text,
  IconButton,
  Icon,
  Icons,
  Tooltip,
  TooltipProvider,
  Menu,
  MenuItem,
  toRem,
  config,
  Line,
  RectCords,
} from 'folds';
import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../components/drawer/focusTrap';

import { PageHeader } from '../../components/page';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { UseStateProvider } from '../../components/UseStateProvider';
import { RoomTopicViewer } from '../../components/room-topic-viewer';
import * as css from './RoomViewHeader.css';
import { copyToClipboard } from '../../utils/dom';
import { copyRoomLinkWithVia } from '../../utils/copyRoomLink';
import { usePushNotice } from '../../hooks/useNotice';
import { LeaveRoomPrompt } from '../../components/leave-room-prompt';
import { InviteUserPrompt } from '../../components/invite-user-prompt';
import { RoomNotificationModeSwitcher } from '../../components/RoomNotificationSwitcher';
import {
  getRoomNotificationMode,
  getRoomNotificationModeIcon,
  useRoomsNotificationPreferencesContext,
} from '../../hooks/useRoomsNotificationPreferences';
import { RoomPinMenu } from './room-pin-menu';
import { RoomMentionsMenu } from './room-mentions-menu/RoomMentionsMenu';
import { JumpToTime } from './jump-to-time';
import { useOpenRoomSettings } from '../../state/hooks/roomSettings';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { navigateAfterModalHistory } from '../../hooks/useModalHistoryClose';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { stopPropagation } from '../../utils/keyboard';
import { getMatrixToRoom } from '../../plugins/matrix-to';
import { useSetMobileNavOpen } from '../../state/mobileNav';
import { RoomMediaAutoLoadItem } from '../../components/RoomMediaAutoLoadItem';
import { PopOut } from '../../components/popout';
import { RoomSummary } from '../../../backend/protocol.gen';
import { useCommand } from '../../../backend/hooks';
import { useMarkAsRead } from '../../hooks/useMarkAsRead';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { aliasOrRoomId, isCallRoom, roomAvatarMxc } from '../../state/rooms';
import { callChatAtom } from '../../state/callEmbed';
import { RoomCallButton } from '../call/RoomCallButton';
import { useRooms } from '../../hooks/useRooms';
import { useSpaceIdOptionally } from '../../hooks/useSpaceRooms';
import { getHomeSearchPath, getSpaceSearchPath, withSearchParam } from '../../pages/pathUtils';
import { _SearchPathSearchParams } from '../../pages/paths';
import { HeaderSearchBar } from './side-search/HeaderSearchBar';
import {
  COMPACT_HEADER_BELOW,
  HEADER_BAR_MIN,
  SEARCH_COLUMN_MAX,
  SEARCH_COLUMN_MIN,
  TIMELINE_MIN,
  SIDE_PARAM,
  SIDE_SEARCH_MIN,
  fullPageSearch,
  useRoomWidth,
  useSideSearch,
  withoutSideSearch,
} from './side-search/sideSearch';

/** The dialogs the room menu opens; the header holds them, not the menu. */
type RoomDialog = 'invite' | 'jump' | 'leave';
/**
 * What a phone's header has no room for: the menu offers it first. Each opens
 * once the menu has closed, so the next sheet takes the menu's place.
 */
type PhoneMenuItems = {
  membersOpen: boolean;
  pinCount: number;
  onMembers: () => void;
  onPinned: () => void;
  onMentions: () => void;
};

type RoomMenuProps = {
  room: RoomSummary;
  phoneItems?: PhoneMenuItems;
  /**
   * The servers a link to the room routes through: known, or on their way
   * (see `RoomViewHeader`).
   */
  via: () => string[] | Promise<string[]>;
  canInvite: boolean;
  requestClose: () => void;
  /** Closes the menu, then opens one of the room's dialogs in its place. */
  openDialog: (dialog: RoomDialog) => void;
};
const RoomMenu = forwardRef<HTMLDivElement, RoomMenuProps>(
  ({ room, phoneItems, via, canInvite, requestClose, openDialog }, ref) => {
    const openSettings = useOpenRoomSettings();
    const spaceId = useSpaceIdOptionally();
    const handleOpenSettings = () => {
      openSettings(room.roomId, spaceId ?? undefined);
      requestClose();
    };
    const notificationPreferences = useRoomsNotificationPreferencesContext();
    const notificationMode = getRoomNotificationMode(notificationPreferences, room.roomId);
    const markAsRead = useMarkAsRead();
    // As the room list shows it (v1.9.3 offered this for a room with an
    // unread entry): nothing in a muted room.
    const hasUnread = room.unread.dot;

    const handleMarkAsRead = () => {
      markAsRead(room.roomId);
      requestClose();
    };

    const pushNotice = usePushNotice();
    // The clipboard is written within the click, as in v1.9.3: a browser
    // may refuse a write that comes later. A room without an address is
    // linked with the servers it routes through; when they are still on
    // their way, the clipboard gets the link once they arrive, never one
    // without them.
    const handleCopyLink = () => {
      const told = (copied: boolean) => {
        if (!copied) pushNotice('Could not copy the link to the room.', 'error');
      };
      if (room.canonicalAlias) {
        copyToClipboard(getMatrixToRoom(room.canonicalAlias)).then(told);
      } else {
        copyRoomLinkWithVia(room.roomId, via()).then(told);
      }
      requestClose();
    };

    const thenOpen = (open: () => void) => () =>
      navigateAfterModalHistory(() => {
        requestClose();
        open();
      });

    return (
      <Menu ref={ref} style={{ maxWidth: toRem(160), width: '100vw' }}>
        {phoneItems && (
          <>
            <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
              <MenuItem
                onClick={thenOpen(phoneItems.onMembers)}
                size="300"
                after={<Icon size="100" src={Icons.User} filled={phoneItems.membersOpen} />}
                radii="300"
                data-testid="room-menu-members"
              >
                <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
                  Members
                </Text>
              </MenuItem>
              <MenuItem
                onClick={thenOpen(phoneItems.onPinned)}
                size="300"
                after={<Icon size="100" src={Icons.Pin} />}
                radii="300"
                data-testid="room-menu-pinned"
              >
                <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
                  Pinned Messages
                </Text>
                {phoneItems.pinCount > 0 && (
                  <Badge variant="Secondary" size="400" fill="Solid" radii="Pill">
                    <Text as="span" size="L400">
                      {phoneItems.pinCount}
                    </Text>
                  </Badge>
                )}
              </MenuItem>
              <MenuItem
                onClick={thenOpen(phoneItems.onMentions)}
                size="300"
                after={<Icon size="100" src={Icons.MessageUnread} />}
                radii="300"
                data-testid="room-menu-mentions"
              >
                <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
                  Recent Mentions
                </Text>
              </MenuItem>
            </Box>
            <Line variant="Surface" size="300" />
          </>
        )}
        <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
          <MenuItem
            onClick={handleMarkAsRead}
            size="300"
            after={<Icon size="100" src={Icons.CheckTwice} />}
            radii="300"
            disabled={!hasUnread}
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
        </Box>
        <Line variant="Surface" size="300" />
        <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
          <MenuItem
            onClick={() => openDialog('invite')}
            variant="Primary"
            fill="None"
            size="300"
            after={<Icon size="100" src={Icons.UserPlus} />}
            radii="300"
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
          <MenuItem
            onClick={() => openDialog('jump')}
            size="300"
            after={<Icon size="100" src={Icons.RecentClock} />}
            radii="300"
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              Jump to Time
            </Text>
          </MenuItem>
        </Box>
        <Line variant="Surface" size="300" />
        <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
          <MenuItem
            onClick={() => openDialog('leave')}
            variant="Critical"
            fill="None"
            size="300"
            after={<Icon size="100" src={Icons.ArrowGoLeft} />}
            radii="300"
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              Leave Room
            </Text>
          </MenuItem>
        </Box>
      </Menu>
    );
  }
);

type RoomViewHeaderProps = {
  room: RoomSummary;
  direct: boolean;
  canInvite: boolean;
  /** Whether the account may join a call in the room. */
  canCall: boolean;
  /** Whether the header is above the room's call rather than its timeline. */
  callView?: boolean;
  /** The room's pinned events, the one pinned first first. */
  pinnedEventIds?: string[];
  canPinEvent: boolean;
  /** Whether the member list is showing, where it has a place of its own. */
  membersOpen: boolean;
  onMembersToggle: () => void;
};
const NO_PINS: string[] = [];
/**
 * The results column's margin (S300) and, on the right, the header's padding
 * (S200) and BAR_END: the bar ends 12px from the column's edge, as its content.
 */
const BAR_END = 4;
const BAR_INSET = 20 + BAR_END;

export function RoomViewHeader({
  room,
  direct,
  canInvite,
  canCall,
  callView,
  pinnedEventIds = NO_PINS,
  canPinEvent,
  membersOpen,
  onMembersToggle,
}: RoomViewHeaderProps) {
  const [chatOpen, setChatOpen] = useAtom(callChatAtom);
  const mediaUrl = useMediaUrl();
  const screenSize = useScreenSizeContext();
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const [dialog, setDialog] = useState<RoomDialog>();
  const { navigateRoom } = useRoomNavigate();
  // The menu goes before its dialog opens. On a phone the menu is a sheet
  // with a history entry of its own: the dialog opens once that entry is
  // gone, or its own entry would be the one Back takes away.
  const openDialog = (next: RoomDialog) =>
    navigateAfterModalHistory(() => {
      setMenuAnchor(undefined);
      setDialog(next);
    });
  const [pinMenuAnchor, setPinMenuAnchor] = useState<RectCords>();
  const [mentionsMenuAnchor, setMentionsMenuAnchor] = useState<RectCords>();

  const [menuRoom, setMenuRoom] = useState(room.roomId);
  if (menuRoom !== room.roomId) {
    setMenuRoom(room.roomId);
    setMenuAnchor(undefined);
    setDialog(undefined);
    setPinMenuAnchor(undefined);
    setMentionsMenuAnchor(undefined);
  }
  const name = room.name || room.canonicalAlias || room.roomId;
  const { topic } = room;
  const avatarUrl = mediaUrl(roomAvatarMxc(room, direct), 96);

  const setMobileNavOpen = useSetMobileNavOpen();

  // The search opens on this room alone: the homeserver's for a room it can
  // read, the device's own index for an encrypted one.
  const navigate = useNavigate();
  const rooms = useRooms();
  const spaceId = useSpaceIdOptionally();

  // The search bar sits at the header's right end, above the member list or
  // the results beside the timeline, while the header has room for it; else
  // a button stands for it. The button opens the results column beside the
  // timeline where both fit, else the full-page search, as on a phone.
  // Nothing covers the messages.
  const location = useLocation();
  const sideSearch = useSideSearch();
  const roomWidth = useRoomWidth();
  const onPhone = screenSize === ScreenSize.Mobile;
  const barInHeader = !onPhone && roomWidth >= HEADER_BAR_MIN;
  const sideFits = !onPhone && roomWidth >= SIDE_SEARCH_MIN;
  const handleSearchClick = () => {
    const path = spaceId ? getSpaceSearchPath(aliasOrRoomId(rooms, spaceId)) : getHomeSearchPath();
    // A search sent beside the room, whose column stepped aside in a window
    // grown too narrow for it, goes on in the full page.
    if (sideSearch.open && sideSearch.params.has('mode')) {
      navigate(`${path}?${fullPageSearch(sideSearch.params)}`);
      return;
    }
    const searchParams: _SearchPathSearchParams = {
      mode: room.encrypted ? 'encrypted' : 'unencrypted',
      rooms: room.roomId,
    };
    navigate(withSearchParam(path, searchParams));
  };
  const openSideSearch = () => {
    const next = withoutSideSearch(sideSearch.params);
    // Pressed again, the button closes the column.
    if (!sideSearch.shown) next.set(SIDE_PARAM, '1');
    navigate({ pathname: location.pathname, search: `?${next.toString()}` }, { replace: true });
  };

  // Get the room's routing servers on entry and refresh when the menu
  // opens. If a lookup is already running, both callers share its result.
  const command = useCommand();
  const { roomId, canonicalAlias } = room;
  const viaRef = useRef<{ roomId: string; servers?: string[]; pending?: Promise<string[]> }>(
    undefined
  );
  const lookUpVia = useCallback((): Promise<string[]> => {
    const { current } = viaRef;
    if (current?.roomId === roomId && current.pending) return current.pending;
    const pending = command('room.via', { roomId });
    viaRef.current = { roomId, pending };
    pending.then(
      (servers) => {
        if (viaRef.current?.pending === pending) viaRef.current = { roomId, servers };
      },
      () => {
        if (viaRef.current?.pending === pending) viaRef.current = { roomId };
      }
    );
    return pending;
  }, [command, roomId]);
  useEffect(() => {
    if (!canonicalAlias) lookUpVia().catch(() => undefined);
  }, [lookUpVia, canonicalAlias]);
  const via = useCallback((): string[] | Promise<string[]> => {
    const known = viaRef.current?.roomId === roomId ? viaRef.current : undefined;
    return known?.pending ?? known?.servers ?? lookUpVia();
  }, [roomId, lookUpVia]);

  // A phone's header keeps the call, the search and the menu beside the
  // room's name; the menu offers the members, pins and mentions first.
  // So does a header narrowed by a column beside the timeline.
  const besideWidth = sideSearch.shown
    ? Math.min(SEARCH_COLUMN_MAX, Math.max(SEARCH_COLUMN_MIN, roomWidth - TIMELINE_MIN))
    : 0;
  const narrowHeader = roomWidth > 0 && roomWidth - besideWidth < COMPACT_HEADER_BELOW;
  const phone = screenSize === ScreenSize.Mobile || narrowHeader;
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  const menuButtonRect = (): RectCords | undefined =>
    menuButtonRef.current?.getBoundingClientRect();
  const phoneItems: PhoneMenuItems | undefined = phone
    ? {
        membersOpen,
        pinCount: pinnedEventIds.length,
        onMembers: onMembersToggle,
        onPinned: () => setPinMenuAnchor(menuButtonRect()),
        onMentions: () => setMentionsMenuAnchor(menuButtonRect()),
      }
    : undefined;

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    menuButtonRef.current = evt.currentTarget;
    setMenuAnchor(evt.currentTarget.getBoundingClientRect());
    if (!canonicalAlias) lookUpVia().catch(() => undefined);
  };

  return (
    <PageHeader balance={screenSize === ScreenSize.Mobile}>
      <Box grow="Yes" gap="300">
        {screenSize === ScreenSize.Mobile && (
          <Box shrink="No" alignItems="Center">
            <IconButton onClick={() => setMobileNavOpen(true)} aria-label="Back">
              <Icon src={Icons.ArrowLeft} />
            </IconButton>
          </Box>
        )}
        <Box grow="Yes" alignItems="Center" gap="300">
          {/* A room without a picture shows its plain glyph, not a colored tile. */}
          {screenSize !== ScreenSize.Mobile && !avatarUrl && !direct && (
            <Box shrink="No" alignItems="Center" style={{ opacity: config.opacity.P400 }}>
              <RoomIcon
                size="400"
                joinRule={room.joinRule ?? 'restricted'}
                roomType={room.roomType}
              />
            </Box>
          )}
          {screenSize !== ScreenSize.Mobile && (avatarUrl || direct) && (
            <Avatar size="300">
              <RoomAvatar
                roomId={room.roomId}
                src={avatarUrl}
                alt={name}
                renderFallback={() => (
                  <RoomIcon
                    size="200"
                    joinRule={room.joinRule ?? 'restricted'}
                    roomType={room.roomType}
                    filled
                  />
                )}
              />
            </Avatar>
          )}
          <Box direction="Column">
            <Text
              size={topic ? 'H5' : 'H3'}
              truncate
              data-testid="room-title"
              aria-live="polite"
              aria-atomic="true"
            >
              <span key={roomId}>{name}</span>
            </Text>
            {topic && (
              <UseStateProvider key={roomId} initial={false}>
                {(viewTopic, setViewTopic) => (
                  <>
                    <DrawerOrModal
                      open={viewTopic}
                      desktopContent
                      scope="room-topic"
                      requestClose={() => setViewTopic(false)}
                      focusTrapOptions={{
                        initialFocus: false,
                        clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
                        allowOutsideClick: drawerAwareAllowOutsideClick,
                        onDeactivate: () => setViewTopic(false),
                        escapeDeactivates: stopPropagation,
                      }}
                    >
                      <RoomTopicViewer
                        name={name}
                        topic={topic}
                        requestClose={() => setViewTopic(false)}
                      />
                    </DrawerOrModal>
                    <Text
                      as="button"
                      type="button"
                      onClick={() => setViewTopic(true)}
                      className={css.HeaderTopic}
                      size="T200"
                      priority="300"
                      truncate
                    >
                      {topic}
                    </Text>
                  </>
                )}
              </UseStateProvider>
            )}
          </Box>
        </Box>
        <Box shrink="No">
          {!callView && !isCallRoom(room) && (
            <RoomCallButton key={roomId} roomId={room.roomId} direct={direct} canCall={canCall} />
          )}
          {callView && (
            <TooltipProvider
              position="Bottom"
              offset={4}
              tooltip={
                <Tooltip>
                  <Text>{chatOpen ? 'Close Chat' : 'Open Chat'}</Text>
                </Tooltip>
              }
            >
              {(triggerRef) => (
                <IconButton
                  fill="None"
                  ref={triggerRef}
                  onClick={() => setChatOpen((open) => !open)}
                  aria-label="Chat"
                  aria-pressed={chatOpen}
                >
                  <Icon size="400" src={Icons.Message} filled={chatOpen} />
                </IconButton>
              )}
            </TooltipProvider>
          )}
          {!phone && (
            <TooltipProvider
              position="Bottom"
              offset={4}
              tooltip={
                <Tooltip>
                  <Text>Pinned Messages</Text>
                </Tooltip>
              }
            >
              {(triggerRef) => (
                <IconButton
                  fill="None"
                  style={{ position: 'relative' }}
                  onClick={(evt: React.MouseEvent<HTMLButtonElement>) =>
                    setPinMenuAnchor(evt.currentTarget.getBoundingClientRect())
                  }
                  ref={triggerRef}
                  aria-label="Pinned messages"
                  aria-pressed={!!pinMenuAnchor}
                >
                  {pinnedEventIds.length > 0 && (
                    <Badge
                      style={{
                        position: 'absolute',
                        left: toRem(3),
                        top: toRem(3),
                      }}
                      variant="Secondary"
                      size="400"
                      fill="Solid"
                      radii="Pill"
                    >
                      <Text as="span" size="L400">
                        {pinnedEventIds.length}
                      </Text>
                    </Badge>
                  )}
                  <Icon size="400" src={Icons.Pin} filled={!!pinMenuAnchor} />
                </IconButton>
              )}
            </TooltipProvider>
          )}
          <PopOut
            anchor={pinMenuAnchor}
            position="Bottom"
            content={
              <FocusTrap
                focusTrapOptions={{
                  initialFocus: false,
                  returnFocusOnDeactivate: false,
                  onDeactivate: () => setPinMenuAnchor(undefined),
                  clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
                  allowOutsideClick: drawerAwareAllowOutsideClick,
                  isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
                  isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
                  escapeDeactivates: stopPropagation,
                }}
              >
                <RoomPinMenu
                  roomId={room.roomId}
                  pinnedEventIds={pinnedEventIds}
                  canPinEvent={canPinEvent}
                  direct={direct}
                  requestClose={() => setPinMenuAnchor(undefined)}
                />
              </FocusTrap>
            }
          />
          {!phone && (
            <TooltipProvider
              position="Bottom"
              offset={4}
              tooltip={
                <Tooltip>
                  <Text>Recent Mentions</Text>
                </Tooltip>
              }
            >
              {(triggerRef) => (
                <IconButton
                  fill="None"
                  onClick={(evt: React.MouseEvent<HTMLButtonElement>) =>
                    setMentionsMenuAnchor(evt.currentTarget.getBoundingClientRect())
                  }
                  ref={triggerRef}
                  aria-label="Recent mentions"
                  aria-pressed={!!mentionsMenuAnchor}
                >
                  <Icon size="400" src={Icons.MessageUnread} filled={!!mentionsMenuAnchor} />
                </IconButton>
              )}
            </TooltipProvider>
          )}
          <PopOut
            anchor={mentionsMenuAnchor}
            position="Bottom"
            content={
              <FocusTrap
                focusTrapOptions={{
                  initialFocus: false,
                  returnFocusOnDeactivate: false,
                  onDeactivate: () => setMentionsMenuAnchor(undefined),
                  clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
                  allowOutsideClick: drawerAwareAllowOutsideClick,
                  isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
                  isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
                  escapeDeactivates: stopPropagation,
                }}
              >
                <RoomMentionsMenu
                  room={room}
                  direct={direct}
                  requestClose={() => setMentionsMenuAnchor(undefined)}
                />
              </FocusTrap>
            }
          />
          {!barInHeader && (
            <TooltipProvider
              position="Bottom"
              offset={4}
              tooltip={
                <Tooltip>
                  <Text>Search in {`${direct ? '@' : '#'}${name}`}</Text>
                </Tooltip>
              }
            >
              {(triggerRef) => (
                <IconButton
                  fill="None"
                  ref={triggerRef}
                  onClick={sideFits ? openSideSearch : handleSearchClick}
                  aria-label="Search in this room"
                  aria-pressed={sideSearch.shown}
                >
                  <Icon size="400" src={Icons.MessageSearch} filled={sideSearch.shown} />
                </IconButton>
              )}
            </TooltipProvider>
          )}
          {!phone && (
            <TooltipProvider
              position="Bottom"
              offset={4}
              tooltip={
                <Tooltip>
                  <Text>{membersOpen ? 'Hide Members' : 'Show Members'}</Text>
                </Tooltip>
              }
            >
              {(triggerRef) => (
                <IconButton
                  fill="None"
                  ref={triggerRef}
                  onClick={onMembersToggle}
                  aria-label="Members"
                  aria-pressed={membersOpen}
                >
                  <Icon size="400" src={Icons.User} filled={membersOpen} />
                </IconButton>
              )}
            </TooltipProvider>
          )}
          <TooltipProvider
            position="Bottom"
            align="End"
            offset={4}
            tooltip={
              <Tooltip>
                <Text>More Options</Text>
              </Tooltip>
            }
          >
            {(triggerRef) => (
              <IconButton
                fill="None"
                onClick={handleOpenMenu}
                ref={triggerRef}
                aria-label="More options"
                aria-pressed={!!menuAnchor}
              >
                <Icon size="400" src={Icons.VerticalDots} filled={!!menuAnchor} />
              </IconButton>
            )}
          </TooltipProvider>
          <PopOut
            anchor={menuAnchor}
            position="Bottom"
            align="End"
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
                <RoomMenu
                  room={room}
                  phoneItems={phoneItems}
                  via={via}
                  canInvite={canInvite}
                  requestClose={() => setMenuAnchor(undefined)}
                  openDialog={openDialog}
                />
              </FocusTrap>
            }
          />
          {barInHeader && (
            <Box
              shrink="No"
              alignItems="Center"
              data-testid="room-header-search"
              // Above the results it is as wide as their column, less the
              // column's margin and the header's own.
              style={
                besideWidth
                  ? { width: toRem(besideWidth - BAR_INSET), marginRight: toRem(BAR_END) }
                  : { width: toRem(244) }
              }
            >
              <HeaderSearchBar key={room.roomId} room={room} direct={direct} />
            </Box>
          )}
          {dialog === 'invite' && (
            <InviteUserPrompt roomId={room.roomId} requestClose={() => setDialog(undefined)} />
          )}
          {dialog === 'jump' && (
            <JumpToTime
              roomId={room.roomId}
              onSubmit={(eventId) => {
                setDialog(undefined);
                navigateRoom(room.roomId, eventId);
              }}
              onCancel={() => setDialog(undefined)}
            />
          )}
          {dialog === 'leave' && (
            <LeaveRoomPrompt
              roomId={room.roomId}
              onDone={() => setDialog(undefined)}
              onCancel={() => setDialog(undefined)}
            />
          )}
        </Box>
      </Box>
    </PageHeader>
  );
}
