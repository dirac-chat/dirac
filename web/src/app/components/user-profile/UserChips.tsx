import React, { MouseEventHandler, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { FocusTrap } from 'focus-trap-react';
import { isKeyHotkey } from 'is-hotkey';
import {
  Menu,
  MenuItem,
  color,
  config,
  Text,
  Line,
  Chip,
  Icon,
  Icons,
  RectCords,
  Spinner,
  toRem,
  Box,
  Scroll,
  Avatar,
} from 'folds';
import { useAtomValue } from 'jotai';
import { getMxIdServer } from '../../utils/matrix';
import { useCloseUserRoomProfile } from '../../state/hooks/userRoomProfile';
import { stopPropagation } from '../../utils/keyboard';
import { copyToClipboard } from '../../utils/dom';
import { getExploreServerPath } from '../../pages/pathUtils';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { RoomAvatar, RoomIcon } from '../room-avatar';
import { nameInitials } from '../../utils/common';
import { useAccount, useCommand } from '../../../backend/hooks';
import { RoomSummary } from '../../../backend/protocol.gen';
import { useRooms } from '../../hooks/useRooms';
import { mDirectAtom } from '../../state/mDirectList';
import { roomAvatarMxc } from '../../state/rooms';
import { getMatrixToUser } from '../../plugins/matrix-to';
import { useTimeoutToggle } from '../../hooks/useTimeoutToggle';
import { useIgnoredUsers } from '../../hooks/useIgnoredUsers';
import { useBlockedMentions } from '../../hooks/useBlockedMentions';
import { useAlive } from '../../hooks/useAlive';
import { CutoutCard } from '../cutout-card';
import { SettingTile } from '../setting-tile';
import { openExternalUrl } from '../../utils/desktop';
import {
  HIDE_USER_MEDIA_TITLE,
  UNHIDE_USER_MEDIA_TITLE,
  hiddenUserMediaKey,
} from '../../state/hiddenMedia';
import { useIsMediaHidden, useSetMediaHidden } from '../../state/hooks/hiddenMedia';
import { navigateAfterModalHistory } from '../../hooks/useModalHistoryClose';
import { PopOut } from '../popout';
import { DrawerOrModal } from '../drawer/DrawerOrModal';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../drawer/focusTrap';
import { ReportViewer } from '../report-viewer/ReportViewer';
import { userReportFailure } from './userReport';

export function ServerChip({ server }: { server: string }) {
  const myServer = getMxIdServer(useAccount());
  const navigate = useNavigate();
  const closeProfile = useCloseUserRoomProfile();
  const [copied, setCopied] = useTimeoutToggle();

  const [cords, setCords] = useState<RectCords>();

  const open: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setCords(evt.currentTarget.getBoundingClientRect());
  };

  const close = () => setCords(undefined);

  return (
    <PopOut
      anchor={cords}
      position="Bottom"
      align="Start"
      offset={4}
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: close,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
            isKeyForward: (evt: KeyboardEvent) => isKeyHotkey('arrowdown', evt),
            isKeyBackward: (evt: KeyboardEvent) => isKeyHotkey('arrowup', evt),
          }}
        >
          <Menu>
            <div style={{ padding: config.space.S100 }}>
              <MenuItem
                variant="Surface"
                fill="None"
                size="300"
                radii="300"
                onClick={() => {
                  copyToClipboard(server);
                  setCopied();
                  close();
                }}
              >
                <Text size="B300">Copy Server</Text>
              </MenuItem>
              <MenuItem
                variant="Surface"
                fill="None"
                size="300"
                radii="300"
                onClick={() => {
                  navigateAfterModalHistory(() => {
                    closeProfile();
                    navigate(getExploreServerPath(server));
                  });
                }}
              >
                <Text size="B300">Explore Community</Text>
              </MenuItem>
            </div>
            <Line size="300" />
            <div style={{ padding: config.space.S100 }}>
              <MenuItem
                variant={myServer === server ? 'Surface' : 'Critical'}
                fill="None"
                size="300"
                radii="300"
                onClick={() => {
                  openExternalUrl(`https://${server}`).catch(() => undefined);
                  close();
                }}
              >
                <Text size="B300">Open in Browser</Text>
              </MenuItem>
            </div>
          </Menu>
        </FocusTrap>
      }
    >
      <Chip
        variant={myServer === server ? 'SurfaceVariant' : 'Warning'}
        radii="Pill"
        before={
          cords ? (
            <Icon size="50" src={Icons.ChevronBottom} />
          ) : (
            <Icon size="50" src={copied ? Icons.Check : Icons.Server} />
          )
        }
        onClick={open}
        aria-pressed={!!cords}
      >
        <Text size="B300" truncate>
          {server}
        </Text>
      </Chip>
    </PopOut>
  );
}

export function ShareChip({ userId }: { userId: string }) {
  const [cords, setCords] = useState<RectCords>();

  const [copied, setCopied] = useTimeoutToggle();

  const open: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setCords(evt.currentTarget.getBoundingClientRect());
  };

  const close = () => setCords(undefined);

  return (
    <PopOut
      anchor={cords}
      position="Bottom"
      align="Start"
      offset={4}
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: close,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
            isKeyForward: (evt: KeyboardEvent) => isKeyHotkey('arrowdown', evt),
            isKeyBackward: (evt: KeyboardEvent) => isKeyHotkey('arrowup', evt),
          }}
        >
          <Menu>
            <div style={{ padding: config.space.S100 }}>
              <MenuItem
                variant="Surface"
                fill="None"
                size="300"
                radii="300"
                onClick={() => {
                  copyToClipboard(userId);
                  setCopied();
                  close();
                }}
              >
                <Text size="B300">Copy User ID</Text>
              </MenuItem>
              <MenuItem
                variant="Surface"
                fill="None"
                size="300"
                radii="300"
                onClick={() => {
                  copyToClipboard(getMatrixToUser(userId));
                  setCopied();
                  close();
                }}
              >
                <Text size="B300">Copy User Link</Text>
              </MenuItem>
            </div>
          </Menu>
        </FocusTrap>
      }
    >
      <Chip
        variant={copied ? 'Success' : 'SurfaceVariant'}
        radii="Pill"
        before={
          cords ? (
            <Icon size="50" src={Icons.ChevronBottom} />
          ) : (
            <Icon size="50" src={copied ? Icons.Check : Icons.Link} />
          )
        }
        onClick={open}
        aria-pressed={!!cords}
      >
        <Text size="B300" truncate>
          Share
        </Text>
      </Chip>
    </PopOut>
  );
}

type MutualRoomsData = {
  rooms: RoomSummary[];
  spaces: RoomSummary[];
  directs: RoomSummary[];
};

const byRoomName = (a: RoomSummary, b: RoomSummary) =>
  a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1;

export function MutualRoomsChip({ userId }: { userId: string }) {
  const command = useCommand();
  const myUserId = useAccount();
  const rooms = useRooms();
  const directs = useAtomValue(mDirectAtom);
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const closeUserRoomProfile = useCloseUserRoomProfile();

  // The rooms this device knows the user to be in. They are asked for once
  // per profile: the answer does not change while it is open.
  const [mutualRoomsState, loadMutualRooms] = useAsyncCallback<string[], unknown, []>(
    useCallback(async () => (await command('user.rooms', { userId })).shared, [command, userId])
  );
  useEffect(() => {
    loadMutualRooms().catch(() => undefined);
  }, [loadMutualRooms]);

  const [cords, setCords] = useState<RectCords>();
  const menuRef = useRef<HTMLDivElement>(null);

  const open: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setCords(evt.currentTarget.getBoundingClientRect());
  };

  const close = () => setCords(undefined);

  const mutual: MutualRoomsData = useMemo(() => {
    const data: MutualRoomsData = {
      rooms: [],
      spaces: [],
      directs: [],
    };

    if (mutualRoomsState.status === AsyncStatus.Success) {
      mutualRoomsState.data
        .map((roomId) => rooms.get(roomId))
        .filter((room): room is RoomSummary => !!room)
        .sort(byRoomName)
        .forEach((room) => {
          if (room.isSpace) {
            data.spaces.push(room);
            return;
          }
          if (directs.has(room.roomId)) {
            data.directs.push(room);
            return;
          }
          data.rooms.push(room);
        });
    }
    return data;
  }, [mutualRoomsState, rooms, directs]);

  if (userId === myUserId || mutualRoomsState.status === AsyncStatus.Error) {
    return null;
  }

  const mutualCount = mutual.rooms.length + mutual.spaces.length + mutual.directs.length;

  const renderItem = (room: RoomSummary) => {
    const { roomId } = room;
    const dm = directs.has(roomId);

    return (
      <MenuItem
        key={roomId}
        variant="Surface"
        fill="None"
        size="300"
        radii="300"
        style={{ paddingLeft: config.space.S100 }}
        onClick={() => {
          navigateAfterModalHistory(() => {
            closeUserRoomProfile();
            if (room.isSpace) {
              navigateSpace(roomId);
            } else {
              navigateRoom(roomId);
            }
          });
        }}
        before={
          <Avatar size="200" radii={dm ? '400' : '300'}>
            {dm || room.isSpace ? (
              <RoomAvatar
                roomId={roomId}
                src={roomAvatarMxc(room, dm)}
                alt={room.name}
                renderFallback={() => (
                  <Text as="span" size="H6">
                    {nameInitials(room.name)}
                  </Text>
                )}
              />
            ) : (
              <RoomIcon size="100" joinRule={room.joinRule} roomType={room.roomType} />
            )}
          </Avatar>
        }
      >
        <Text size="B300" truncate>
          {room.name}
        </Text>
      </MenuItem>
    );
  };

  return (
    <PopOut
      anchor={cords}
      position="Bottom"
      align="Start"
      offset={4}
      content={
        mutualRoomsState.status === AsyncStatus.Success ? (
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              onDeactivate: close,
              clickOutsideDeactivates: true,
              escapeDeactivates: stopPropagation,
              isKeyForward: (evt: KeyboardEvent) => isKeyHotkey('arrowdown', evt),
              isKeyBackward: (evt: KeyboardEvent) => isKeyHotkey('arrowup', evt),
              // Mutual rooms we have no local Room for are filtered out, so the list can be empty.
              fallbackFocus: () => menuRef.current as HTMLDivElement,
            }}
          >
            <Menu
              ref={menuRef}
              tabIndex={-1}
              style={{
                display: 'flex',
                maxWidth: toRem(200),
                maxHeight: '80vh',
              }}
            >
              <Box grow="Yes">
                <Scroll size="300" hideTrack>
                  <Box
                    direction="Column"
                    gap="400"
                    style={{ padding: config.space.S200, paddingRight: 0 }}
                  >
                    {mutual.spaces.length > 0 && (
                      <Box direction="Column" gap="100">
                        <Text style={{ paddingLeft: config.space.S100 }} size="L400">
                          Spaces
                        </Text>
                        {mutual.spaces.map(renderItem)}
                      </Box>
                    )}
                    {mutual.rooms.length > 0 && (
                      <Box direction="Column" gap="100">
                        <Text style={{ paddingLeft: config.space.S100 }} size="L400">
                          Rooms
                        </Text>
                        {mutual.rooms.map(renderItem)}
                      </Box>
                    )}
                    {mutual.directs.length > 0 && (
                      <Box direction="Column" gap="100">
                        <Text style={{ paddingLeft: config.space.S100 }} size="L400">
                          Direct Messages
                        </Text>
                        {mutual.directs.map(renderItem)}
                      </Box>
                    )}
                  </Box>
                </Scroll>
              </Box>
            </Menu>
          </FocusTrap>
        ) : null
      }
    >
      <Chip
        variant="SurfaceVariant"
        radii="Pill"
        before={mutualRoomsState.status === AsyncStatus.Loading && <Spinner size="50" />}
        disabled={mutualRoomsState.status !== AsyncStatus.Success || mutualCount === 0}
        onClick={open}
        aria-pressed={!!cords}
      >
        <Text size="B300">
          {mutualRoomsState.status === AsyncStatus.Success &&
            `${mutualCount} Mutual ${mutualCount === 1 ? 'Room' : 'Rooms'}`}
          {mutualRoomsState.status === AsyncStatus.Loading && 'Mutual Rooms'}
        </Text>
      </Chip>
    </PopOut>
  );
}

export function IgnoredUserAlert() {
  return (
    <CutoutCard style={{ padding: config.space.S200 }} variant="Critical">
      <SettingTile>
        <Box direction="Column" gap="200">
          <Box gap="200" justifyContent="SpaceBetween">
            <Text size="L400">Blocked User</Text>
          </Box>
          <Box direction="Column">
            <Text size="T200">You do not receive any messages or invites from this user.</Text>
          </Box>
        </Box>
      </SettingTile>
    </CutoutCard>
  );
}

function UserReport({ userId, requestClose }: { userId: string; requestClose: () => void }) {
  const command = useCommand();
  const send = useCallback(
    (reason: string) =>
      command('raw.request', {
        method: 'POST',
        path: `/_matrix/client/v3/users/${encodeURIComponent(userId)}/report`,
        body: { reason },
      }),
    [command, userId]
  );
  return (
    <DrawerOrModal
      open
      dialog
      scope="user-report"
      label="Report User"
      requestClose={requestClose}
      focusTrapOptions={{
        initialFocus: false,
        onDeactivate: requestClose,
        clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
        allowOutsideClick: drawerAwareAllowOutsideClick,
        escapeDeactivates: stopPropagation,
      }}
    >
      <ReportViewer
        title="Report User"
        description="Report this user to your homeserver, which may then notify the appropriate people to take action."
        send={send}
        done="User has been reported to your homeserver."
        failed={userReportFailure}
        requestClose={requestClose}
      />
    </DrawerOrModal>
  );
}

export function OptionsChip({ userId }: { userId: string }) {
  const command = useCommand();
  const alive = useAlive();
  const [cords, setCords] = useState<RectCords>();
  const [reporting, setReporting] = useState(false);
  const [mentionError, setMentionError] = useState<string>();

  const open: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMentionError(undefined);
    setCords(evt.currentTarget.getBoundingClientRect());
  };

  const close = () => {
    setMentionError(undefined);
    setCords(undefined);
  };

  const ignoredUsers = useIgnoredUsers();
  const ignored = ignoredUsers.includes(userId);

  const [ignoreState, toggleIgnore] = useAsyncCallback(
    useCallback(async () => {
      await command(ignored ? 'user.unignore' : 'user.ignore', { userIds: [userId] });
    }, [command, userId, ignored])
  );
  const ignoring = ignoreState.status === AsyncStatus.Loading;

  const blockedMentions = useBlockedMentions();
  const mentionsBlocked = blockedMentions.includes(userId);

  const [mentionState, toggleMentions] = useAsyncCallback(
    useCallback(async () => {
      await command('notifications.setBlockedMention', {
        userId,
        blocked: !mentionsBlocked,
      });
    }, [command, userId, mentionsBlocked])
  );
  const togglingMentions = mentionState.status === AsyncStatus.Loading;

  const mediaFilterKey = hiddenUserMediaKey(userId);
  const mediaHidden = useIsMediaHidden(mediaFilterKey);
  const setMediaHidden = useSetMediaHidden();

  return (
    <PopOut
      anchor={cords}
      position="Bottom"
      align="Start"
      offset={4}
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: close,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
            isKeyForward: (evt: KeyboardEvent) => isKeyHotkey('arrowdown', evt),
            isKeyBackward: (evt: KeyboardEvent) => isKeyHotkey('arrowup', evt),
          }}
        >
          <Menu>
            <div style={{ padding: config.space.S100 }}>
              <MenuItem
                fill="None"
                size="300"
                radii="300"
                onClick={() => {
                  setMediaHidden({ type: mediaHidden ? 'SHOW' : 'HIDE', key: mediaFilterKey });
                  close();
                }}
                before={<Icon size="50" src={Icons.ShieldUser} />}
                title={mediaHidden ? UNHIDE_USER_MEDIA_TITLE : HIDE_USER_MEDIA_TITLE}
              >
                <Text size="B300">{mediaHidden ? "Unhide User's Media" : "Hide User's Media"}</Text>
              </MenuItem>
              <MenuItem
                fill="None"
                size="300"
                radii="300"
                onClick={() => {
                  setMentionError(undefined);
                  toggleMentions().then(
                    () => {
                      if (alive()) close();
                    },
                    (err) => {
                      if (alive()) {
                        setMentionError(
                          err instanceof Error ? err.message : 'Could not save to your homeserver.'
                        );
                      }
                    }
                  );
                }}
                before={
                  togglingMentions ? (
                    <Spinner variant="Secondary" size="50" />
                  ) : (
                    <Icon size="50" src={mentionsBlocked ? Icons.Bell : Icons.BellMute} />
                  )
                }
                disabled={togglingMentions}
                title={
                  mentionsBlocked
                    ? 'Allow mentions, highlights, and @room from this user'
                    : 'Treat mentions, highlights, and @room from this user as ordinary messages'
                }
              >
                <Text size="B300">{mentionsBlocked ? 'Allow Mentions' : 'Block Mentions'}</Text>
              </MenuItem>
              {mentionError && (
                <div
                  style={{
                    padding: `${config.space.S100} ${config.space.S200}`,
                    maxWidth: toRem(220),
                  }}
                >
                  <Text size="T200" style={{ color: color.Critical.Main }}>
                    {mentionError}
                  </Text>
                </div>
              )}
              <MenuItem
                variant="Critical"
                fill="None"
                size="300"
                radii="300"
                onClick={() => {
                  toggleIgnore().catch(() => undefined);
                  close();
                }}
                before={
                  ignoring ? (
                    <Spinner variant="Critical" size="50" />
                  ) : (
                    <Icon size="50" src={Icons.Prohibited} />
                  )
                }
                disabled={ignoring}
              >
                <Text size="B300">{ignored ? 'Unblock User' : 'Block User'}</Text>
              </MenuItem>
              <MenuItem
                variant="Critical"
                fill="None"
                size="300"
                radii="300"
                onClick={() => {
                  setReporting(true);
                  close();
                }}
                before={<Icon size="50" src={Icons.Warning} />}
              >
                <Text size="B300">Report User</Text>
              </MenuItem>
            </div>
          </Menu>
        </FocusTrap>
      }
    >
      <Chip
        variant="SurfaceVariant"
        radii="Pill"
        onClick={open}
        aria-pressed={!!cords}
        aria-label="User options"
      >
        {ignoring || togglingMentions ? (
          <Spinner variant="Secondary" size="50" />
        ) : (
          <Icon size="50" src={Icons.HorizontalDots} />
        )}
      </Chip>
      {reporting && <UserReport userId={userId} requestClose={() => setReporting(false)} />}
    </PopOut>
  );
}
