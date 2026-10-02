import React, { MouseEventHandler, forwardRef, useState } from 'react';
import FocusTrap from 'focus-trap-react';
import {
  Box,
  Avatar,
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
import { LeaveRoomPrompt } from '../../components/leave-room-prompt';
import { InviteUserPrompt } from '../../components/invite-user-prompt';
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
import { roomAvatarMxc } from '../../state/rooms';

type RoomMenuProps = {
  room: RoomSummary;
  canInvite: boolean;
  requestClose: () => void;
};
const RoomMenu = forwardRef<HTMLDivElement, RoomMenuProps>(
  ({ room, canInvite, requestClose }, ref) => {
    const command = useCommand();
    const [invitePrompt, setInvitePrompt] = useState(false);
    const markAsRead = useMarkAsRead();
    const { unread } = room;
    const hasUnread =
      unread.messages > 0 || unread.notifications > 0 || unread.mentions > 0 || unread.markedUnread;

    const handleMarkAsRead = () => {
      markAsRead(room.roomId);
      requestClose();
    };

    const handleCopyLink = () => {
      requestClose();
      if (room.canonicalAlias) {
        copyToClipboard(getMatrixToRoom(room.canonicalAlias));
        return;
      }
      command('room.via', { roomId: room.roomId })
        .catch(() => [] as string[])
        .then((via) => copyToClipboard(getMatrixToRoom(room.roomId, via)));
    };

    return (
      <Menu ref={ref} style={{ maxWidth: toRem(160), width: '100vw' }}>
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
          <RoomMediaAutoLoadItem roomId={room.roomId} onClose={requestClose} />
        </Box>
        <Line variant="Surface" size="300" />
        <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
          <MenuItem
            onClick={() => setInvitePrompt(true)}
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
          {invitePrompt && (
            <InviteUserPrompt
              roomId={room.roomId}
              requestClose={() => {
                setInvitePrompt(false);
                requestClose();
              }}
            />
          )}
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

type RoomViewHeaderProps = {
  room: RoomSummary;
  direct: boolean;
  canInvite: boolean;
  /** Whether the member list is showing, where it has a place of its own. */
  membersOpen: boolean;
  onMembersToggle: () => void;
};
export function RoomViewHeader({
  room,
  direct,
  canInvite,
  membersOpen,
  onMembersToggle,
}: RoomViewHeaderProps) {
  const mediaUrl = useMediaUrl();
  const screenSize = useScreenSizeContext();
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();

  const { name, topic } = room;
  const avatarUrl = mediaUrl(roomAvatarMxc(room, direct), 96);

  const setMobileNavOpen = useSetMobileNavOpen();

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuAnchor(evt.currentTarget.getBoundingClientRect());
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
          {screenSize !== ScreenSize.Mobile && (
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
            <Text size={topic ? 'H5' : 'H3'} truncate data-testid="room-title">
              {name}
            </Text>
            {topic && (
              <UseStateProvider initial={false}>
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
                  canInvite={canInvite}
                  requestClose={() => setMenuAnchor(undefined)}
                />
              </FocusTrap>
            }
          />
        </Box>
      </Box>
    </PageHeader>
  );
}
