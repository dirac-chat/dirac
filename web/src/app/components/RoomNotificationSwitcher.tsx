import {
  Box,
  config,
  Icon,
  Icons,
  Line,
  Menu,
  MenuItem,
  RectCords,
  Text,
} from 'folds';
import React, { MouseEventHandler, ReactNode, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { drawerAwareAllowOutsideClick, drawerAwareClickOutsideDeactivates } from './drawer/focusTrap';
import { stopPropagation } from '../utils/keyboard';
import { PopOut } from './popout';
import {
  getRoomNotificationModeIcon,
  RoomNotificationMode,
} from '../hooks/useRoomsNotificationPreferences';
import { useRoomNotificationOverride } from '../hooks/useNotificationSettings';
import { useSetRoomNotificationOverrides } from '../state/hooks/roomNotificationOverrides';
import { useRoomNotificationSyncController } from '../state/hooks/roomNotificationSync';
import {
  RegularNotificationLevel,
  RoomNotificationOverride,
  SpecialNotificationLevel,
} from '../notifications/types';

const REGULAR_MODES: Array<{ label: string; value?: RegularNotificationLevel; icon: RoomNotificationMode }> = [
  { label: 'Default', value: undefined, icon: RoomNotificationMode.Default },
  { label: 'Notify Loud', value: 'notify_loud', icon: RoomNotificationMode.NotifyLoud },
  { label: 'Notify Silent', value: 'notify_silent', icon: RoomNotificationMode.NotifySilent },
  { label: 'Show Unread', value: 'show_unread', icon: RoomNotificationMode.ShowUnread },
  { label: 'Ignore', value: 'ignore', icon: RoomNotificationMode.Ignore },
];

const SPECIAL_MODES: Array<{ label: string; value?: SpecialNotificationLevel }> = [
  { label: 'Default', value: undefined },
  { label: 'Notify Loud', value: 'notify_loud' },
  { label: 'Notify Silent', value: 'notify_silent' },
  { label: 'Show Ping', value: 'show_ping' },
  { label: 'Disable', value: 'disable' },
];

type NotificationModeSwitcherProps = {
  roomId: string;
  children: (
    handleOpen: MouseEventHandler<HTMLButtonElement>,
    opened: boolean,
    changing: boolean
  ) => ReactNode;
};

export function RoomNotificationModeSwitcher({
  roomId,
  children,
}: NotificationModeSwitcherProps) {
  const setRoomNotificationOverrides = useSetRoomNotificationOverrides();
  const roomOverride = useRoomNotificationOverride(roomId);
  const syncController = useRoomNotificationSyncController();
  const [menuCords, setMenuCords] = useState<RectCords>();

  const muted = roomOverride.muted === true;
  // `pending-join` behaves exactly like off until the user answers the join
  // prompt, so it says the same thing: nothing here leaves this device yet.
  const deviceOnlyMute =
    syncController.status === 'off' || syncController.status === 'pending-join';

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuCords(evt.currentTarget.getBoundingClientRect());
  };

  const handleClose = () => {
    setMenuCords(undefined);
  };

  const updateOverride = (
    updater: (current: RoomNotificationOverride) => RoomNotificationOverride
  ) => {
    setRoomNotificationOverrides({ type: 'UPDATE', roomId, updater });
  };

  const handleRegularChange = (regularMessages?: RegularNotificationLevel) => {
    updateOverride((current) => ({
      ...current,
      regularMessages,
    }));
  };

  const handleSpecialChange = (specialMessages?: SpecialNotificationLevel) => {
    updateOverride((current) => ({
      ...current,
      specialMessages,
    }));
  };

  const toggleSuppressAtRoom = () => {
    updateOverride((current) => ({
      ...current,
      suppressAtRoom: current.suppressAtRoom ? undefined : true,
    }));
  };

  const toggleMute = () => {
    updateOverride((current) => ({
      ...current,
      muted: current.muted ? undefined : true,
    }));
  };

  const getSpecialIcon = (mode?: SpecialNotificationLevel) => {
    if (mode === 'disable') return Icons.BellMute;
    if (mode === 'show_ping') return Icons.BellPing;
    if (mode === 'notify_loud') return Icons.BellRing;
    return Icons.Bell;
  };

  const isRegularSelected = (value?: RegularNotificationLevel) =>
    roomOverride.regularMessages === value ||
    (!roomOverride.regularMessages && value === undefined);

  const isSpecialSelected = (value?: SpecialNotificationLevel) =>
    roomOverride.specialMessages === value ||
    (!roomOverride.specialMessages && value === undefined);

  return (
    <PopOut
      anchor={menuCords}
      offset={5}
      position="Right"
      align="Start"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: handleClose,
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            isKeyForward: (evt: KeyboardEvent) =>
              evt.key === 'ArrowDown' || evt.key === 'ArrowRight',
            isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp' || evt.key === 'ArrowLeft',
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu>
            <Box direction="Column" gap="100" style={{ padding: config.space.S100, minWidth: 220 }}>
              <Box
                direction="Column"
                gap="0"
                alignItems="Center"
                style={{ padding: `${config.space.S100} 0` }}
              >
                <Text size="T200" priority="300" align="Center">
                  Regular Messages
                </Text>
              </Box>
              <Box direction="Column" gap="100" role="group" aria-label="Regular Messages">
                {REGULAR_MODES.map((mode) => (
                  <MenuItem
                    key={mode.label}
                    size="300"
                    variant="Surface"
                    radii="300"
                    aria-current={isRegularSelected(mode.value)}
                    disabled={muted}
                    onClick={() => handleRegularChange(mode.value)}
                    before={
                      <Icon
                        size="100"
                        src={getRoomNotificationModeIcon(mode.icon)}
                        filled={isRegularSelected(mode.value)}
                      />
                    }
                  >
                    <Text size="T300">
                      {isRegularSelected(mode.value) ? <b>{mode.label}</b> : mode.label}
                    </Text>
                  </MenuItem>
                ))}
              </Box>
              <Line variant="Surface" size="300" />
              <Box
                direction="Column"
                gap="0"
                alignItems="Center"
                style={{ padding: `${config.space.S100} 0` }}
              >
                <Text size="T200" priority="300" align="Center">
                  @mentions & highlights
                </Text>
              </Box>
              <Box direction="Column" gap="100" role="group" aria-label="@mentions & highlights">
                {SPECIAL_MODES.map((mode) => (
                  <MenuItem
                    key={mode.label}
                    size="300"
                    variant="Surface"
                    radii="300"
                    aria-current={isSpecialSelected(mode.value)}
                    disabled={muted}
                    onClick={() => handleSpecialChange(mode.value)}
                    before={
                      <Icon
                        size="100"
                        src={getSpecialIcon(mode.value)}
                        filled={isSpecialSelected(mode.value)}
                      />
                    }
                  >
                    <Text size="T300">
                      {isSpecialSelected(mode.value) ? <b>{mode.label}</b> : mode.label}
                    </Text>
                  </MenuItem>
                ))}
              </Box>
              <Line variant="Surface" size="300" />
              <Box
                direction="Column"
                gap="0"
                alignItems="Center"
                style={{ padding: `${config.space.S100} 0` }}
              >
                <Text size="T200" priority="300" align="Center">
                  Room Overrides
                </Text>
              </Box>
              <MenuItem
                size="300"
                variant="Surface"
                radii="300"
                role="switch"
                aria-checked={roomOverride.suppressAtRoom === true}
                disabled={muted}
                onClick={toggleSuppressAtRoom}
                before={
                  <Icon
                    size="100"
                    src={roomOverride.suppressAtRoom ? Icons.Check : Icons.BellPing}
                    filled={roomOverride.suppressAtRoom}
                  />
                }
              >
                <Text size="T300">
                  {roomOverride.suppressAtRoom ? <b>Suppress @room</b> : 'Suppress @room'}
                </Text>
              </MenuItem>
              <MenuItem
                size="300"
                variant="Surface"
                radii="300"
                role="switch"
                aria-checked={roomOverride.muted === true}
                onClick={toggleMute}
                before={
                  <Icon
                    size="100"
                    src={roomOverride.muted ? Icons.BellMute : Icons.Bell}
                    filled={roomOverride.muted}
                  />
                }
              >
                <Text size="T300">{roomOverride.muted ? <b>Mute Room</b> : 'Mute Room'}</Text>
              </MenuItem>
              {deviceOnlyMute && (
                <Box
                  direction="Column"
                  gap="0"
                  style={{ padding: `0 ${config.space.S200} ${config.space.S100}` }}
                >
                  <Text size="T200" priority="300">
                    Applies to this device only
                  </Text>
                </Box>
              )}
            </Box>
          </Menu>
        </FocusTrap>
      }
    >
      {children(handleOpenMenu, !!menuCords, false)}
    </PopOut>
  );
}
