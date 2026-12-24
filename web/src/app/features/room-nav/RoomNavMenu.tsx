import React, { useState } from 'react';
import { Icon, Icons, Line, Spinner } from 'folds';
import { LeavePrompt } from '../../components/leave-prompt';
import { NavMenuGroup, NavMenuItem } from '../../components/nav';
import { RoomMediaAutoLoadItem } from '../../components/RoomMediaAutoLoadItem';
import { RoomNotificationModeSwitcher } from '../../components/RoomNotificationSwitcher';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useCopyRoomLink } from '../../hooks/useCopyRoomLink';
import { useMarkAsRead } from '../../hooks/useMarkAsRead';
import { usePinnedRoomIds, usePinnedRoomsActions } from '../../hooks/usePinnedRooms';
import { useOwnPermissions, useRoomDetails } from '../../hooks/useRoomDetails';
import {
  getRoomNotificationMode,
  getRoomNotificationModeIcon,
  useRoomsNotificationPreferencesContext,
} from '../../hooks/useRoomsNotificationPreferences';
import { useRoomSummary } from '../../hooks/useRooms';
import { useRoomUnread } from '../../state/hooks/unread';
import { roomToUnreadAtom } from '../../state/room/roomToUnread';
import { InvitePeople } from '../invite-people';
import { useEncryptedSearchAvailability } from '../message-search/searchIndex';
import { useOpenSettings } from '../preferences/useSettingsPlace';

function PinItem({ roomId }: { roomId: string }) {
  const pinned = usePinnedRoomIds().includes(roomId);
  const { pinRoom, unpinRoom } = usePinnedRoomsActions();
  const [state, toggle] = useAsyncCallback<void, Error, []>(() =>
    pinned ? unpinRoom(roomId) : pinRoom(roomId)
  );
  const saving = state.status === AsyncStatus.Loading;

  return (
    <NavMenuItem
      icon={
        saving ? (
          <Spinner size="100" variant="Secondary" />
        ) : (
          <Icon size="100" src={Icons.Pin} filled={pinned} />
        )
      }
      // Not `disabled`: the keyboard would lose its place in the menu.
      aria-disabled={saving}
      onClick={() => {
        if (!saving) toggle().catch(() => undefined);
      }}
    >
      {pinned ? 'Unpin Room' : 'Pin Room'}
    </NavMenuItem>
  );
}

/** What the menu of a room's row offers. */
export function RoomNavMenu({
  roomId,
  requestClose,
}: {
  roomId: string;
  requestClose: () => void;
}) {
  const encrypted = useRoomSummary(roomId)?.encrypted;
  const unread = useRoomUnread(roomId, roomToUnreadAtom);
  const mode = getRoomNotificationMode(useRoomsNotificationPreferencesContext(), roomId);
  const canInvite = useOwnPermissions(useRoomDetails(roomId)).action('invite');
  const index = useEncryptedSearchAvailability();
  const markAsRead = useMarkAsRead();
  const copyLink = useCopyRoomLink('room');
  const openSettings = useOpenSettings();
  const [asked, setAsked] = useState<'invite' | 'leave'>();
  const thenClose = (act: () => void) => () => {
    act();
    requestClose();
  };

  return (
    <>
      <NavMenuGroup>
        <NavMenuItem
          icon={Icons.CheckTwice}
          disabled={!unread}
          onClick={thenClose(() => markAsRead(roomId))}
        >
          Mark as Read
        </NavMenuItem>
        <RoomNotificationModeSwitcher roomId={roomId}>
          {(handleOpen, opened) => (
            <NavMenuItem
              icon={getRoomNotificationModeIcon(mode)}
              aria-pressed={opened}
              onClick={handleOpen}
            >
              Notifications
            </NavMenuItem>
          )}
        </RoomNotificationModeSwitcher>
        <RoomMediaAutoLoadItem roomId={roomId} onClose={requestClose} />
        {encrypted && index.encryptedSearchEnabled && (
          <NavMenuItem
            icon={index.unavailableReason ? Icons.Warning : Icons.Search}
            onClick={thenClose(() => openSettings({ room: roomId, page: 'mine-media' }))}
          >
            {index.unavailableReason ? 'Search Index Unavailable' : 'Search Index'}
          </NavMenuItem>
        )}
      </NavMenuGroup>
      <Line variant="Surface" size="300" />
      <NavMenuGroup>
        <PinItem roomId={roomId} />
        <NavMenuItem
          icon={Icons.UserPlus}
          variant="Primary"
          fill="None"
          aria-pressed={asked === 'invite'}
          disabled={!canInvite}
          onClick={() => setAsked('invite')}
        >
          Invite
        </NavMenuItem>
        <NavMenuItem icon={Icons.Link} onClick={thenClose(() => copyLink(roomId))}>
          Copy Link
        </NavMenuItem>
        <NavMenuItem icon={Icons.Setting} onClick={thenClose(() => openSettings({ room: roomId }))}>
          Room Settings
        </NavMenuItem>
      </NavMenuGroup>
      <Line variant="Surface" size="300" />
      <NavMenuGroup>
        <NavMenuItem
          icon={Icons.ArrowGoLeft}
          variant="Critical"
          fill="None"
          aria-pressed={asked === 'leave'}
          onClick={() => setAsked('leave')}
        >
          Leave Room
        </NavMenuItem>
      </NavMenuGroup>
      {asked === 'invite' && (
        <InvitePeople roomId={roomId} requestClose={() => setAsked(undefined)} />
      )}
      {asked === 'leave' && (
        <LeavePrompt roomId={roomId} onDone={requestClose} onCancel={() => setAsked(undefined)} />
      )}
    </>
  );
}
