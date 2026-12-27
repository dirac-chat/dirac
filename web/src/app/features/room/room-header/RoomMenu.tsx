import React, { Ref } from 'react';
import { Icon, IconSrc, Icons, Line, Menu, MenuItem, Text, toRem } from 'folds';
import type { RoomSummary } from '../../../../backend/protocol.gen';
import { RoomMediaAutoLoadItem } from '../../../components/RoomMediaAutoLoadItem';
import { useMarkAsRead } from '../../../hooks/useMarkAsRead';
import { navigateAfterModalHistory } from '../../../hooks/useModalHistoryClose';
import { useOpenSettings } from '../../preferences/useSettingsPlace';
import { NotificationsItem } from '../../room-notifications';
import { CountBadge } from './HeaderButton';
import * as css from '../RoomViewHeader.css';

type ItemProps = {
  icon: IconSrc;
  children: string;
  onClick: () => void;
  disabled?: boolean;
  /** Set on what stands beside the room: whether it is there. */
  lit?: boolean;
  count?: number;
  tone?: 'Primary' | 'Critical';
  testId?: string;
};

function Item({ icon, children, onClick, disabled, lit, count = 0, tone, testId }: ItemProps) {
  return (
    <MenuItem
      size="300"
      radii="300"
      variant={tone}
      fill={tone && 'None'}
      disabled={disabled}
      aria-pressed={lit}
      data-testid={testId}
      onClick={onClick}
      after={<Icon size="100" src={icon} filled={lit} />}
    >
      <Text as="span" className={css.MenuWords} size="T300" truncate>
        {children}
      </Text>
      {count > 0 && <CountBadge count={count} />}
    </MenuItem>
  );
}

/** What the menu opens in a dialog of its own. */
export type MenuDialog = 'invite' | 'jump' | 'leave';

/** What a narrow header has no buttons for. */
export type BesideItems = {
  /** Undefined where the header has a button for them. */
  members?: { open: boolean; toggle: () => void };
  pins: { open: boolean; toggle: () => void; count: number };
  mentions: { open: boolean; toggle: () => void };
};

type RoomMenuProps = {
  /** Its frame, for the trap that keeps the focus in it. */
  ref?: Ref<HTMLDivElement>;
  room: RoomSummary;
  canInvite: boolean;
  beside?: BesideItems;
  onCopyLink: () => void;
  onDialog: (dialog: MenuDialog) => void;
  requestClose: () => void;
};

export function RoomMenu({
  ref,
  room,
  canInvite,
  beside,
  onCopyLink,
  onDialog,
  requestClose,
}: RoomMenuProps) {
  const { roomId } = room;
  const markAsRead = useMarkAsRead();
  const openSettings = useOpenSettings();

  /** Done at once, within the press. */
  const now = (act: () => void) => () => {
    act();
    requestClose();
  };
  /**
   * Opened once the menu is gone. As a sheet it has a step of its own in the
   * history: what opened before that is taken back would go with it.
   */
  const afterwards = (open: () => void) => () =>
    navigateAfterModalHistory(() => {
      requestClose();
      open();
    });

  return (
    <Menu ref={ref} style={{ width: '100vw', maxWidth: toRem(200) }}>
      {beside && (
        <>
          <div className={css.MenuGroup}>
            {beside.members && (
              <Item
                icon={Icons.User}
                lit={beside.members.open}
                testId="room-menu-members"
                onClick={afterwards(beside.members.toggle)}
              >
                Members
              </Item>
            )}
            <Item
              icon={Icons.Pin}
              lit={beside.pins.open}
              count={beside.pins.count}
              testId="room-menu-pinned"
              onClick={afterwards(beside.pins.toggle)}
            >
              Pinned Messages
            </Item>
            <Item
              icon={Icons.MessageUnread}
              lit={beside.mentions.open}
              testId="room-menu-mentions"
              onClick={afterwards(beside.mentions.toggle)}
            >
              Recent Mentions
            </Item>
          </div>
          <Line variant="Surface" size="300" />
        </>
      )}
      <div className={css.MenuGroup}>
        <Item
          icon={Icons.CheckTwice}
          disabled={!room.unread.dot}
          onClick={now(() => markAsRead(roomId))}
        >
          Mark as Read
        </Item>
        <NotificationsItem room={room} requestClose={requestClose} />
        <RoomMediaAutoLoadItem roomId={roomId} onClose={requestClose} />
      </div>
      <Line variant="Surface" size="300" />
      <div className={css.MenuGroup}>
        <Item
          icon={Icons.UserPlus}
          tone="Primary"
          disabled={!canInvite}
          onClick={afterwards(() => onDialog('invite'))}
        >
          Invite
        </Item>
        <Item icon={Icons.Link} onClick={now(onCopyLink)}>
          Copy Link
        </Item>
        <Item icon={Icons.Setting} onClick={afterwards(() => openSettings({ room: roomId }))}>
          Room Settings
        </Item>
        <Item icon={Icons.RecentClock} onClick={afterwards(() => onDialog('jump'))}>
          Jump to Time
        </Item>
      </div>
      <Line variant="Surface" size="300" />
      <div className={css.MenuGroup}>
        <Item
          icon={Icons.ArrowGoLeft}
          tone="Critical"
          onClick={afterwards(() => onDialog('leave'))}
        >
          Leave Room
        </Item>
      </div>
    </Menu>
  );
}
