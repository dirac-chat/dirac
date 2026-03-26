import {
  Box,
  config,
  Icon,
  Icons,
  Menu,
  MenuItem,
  PopOut,
  RectCords,
  Text,
} from 'folds';
import React, { MouseEventHandler, ReactNode, useMemo, useState } from 'react';
import FocusTrap from 'focus-trap-react';
import { stopPropagation } from '../utils/keyboard';
import {
  getRoomNotificationModeIcon,
  RoomNotificationMode,
} from '../hooks/useRoomsNotificationPreferences';
import {
  updateRoomNotificationSettings,
  useRoomNotificationOverride,
  useSetNotificationSettings,
} from '../hooks/useNotificationSettings';
import {
  RegularNotificationLevel,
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
  const setNotificationSettings = useSetNotificationSettings();
  const roomOverride = useRoomNotificationOverride(roomId);
  const [menuCords, setMenuCords] = useState<RectCords>();

  const muted = roomOverride.muted === true;

  const regularLabel = useMemo(
    () => REGULAR_MODES.find((mode) => mode.value === roomOverride.regularMessages)?.label ?? 'Default',
    [roomOverride.regularMessages]
  );
  const specialLabel = useMemo(
    () => SPECIAL_MODES.find((mode) => mode.value === roomOverride.specialMessages)?.label ?? 'Default',
    [roomOverride.specialMessages]
  );

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuCords(evt.currentTarget.getBoundingClientRect());
  };

  const handleClose = () => {
    setMenuCords(undefined);
  };

  const updateOverride = (updater: Parameters<typeof updateRoomNotificationSettings>[2]) => {
    setNotificationSettings((current) => updateRoomNotificationSettings(current, roomId, updater));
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
            clickOutsideDeactivates: true,
            isKeyForward: (evt: KeyboardEvent) =>
              evt.key === 'ArrowDown' || evt.key === 'ArrowRight',
            isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp' || evt.key === 'ArrowLeft',
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu>
            <Box direction="Column" gap="100" style={{ padding: config.space.S100, minWidth: 220 }}>
              <Text size="L400">Regular Messages</Text>
              {REGULAR_MODES.map((mode) => (
                <MenuItem
                  key={mode.label}
                  size="300"
                  variant="Surface"
                  radii="300"
                  disabled={muted}
                  onClick={() => handleRegularChange(mode.value)}
                  before={
                    <Icon
                      size="100"
                      src={getRoomNotificationModeIcon(mode.icon)}
                      filled={roomOverride.regularMessages === mode.value || (!roomOverride.regularMessages && mode.value === undefined)}
                    />
                  }
                >
                  <Text size="T300">{mode.label}</Text>
                </MenuItem>
              ))}
              <Box style={{ paddingTop: config.space.S100 }}>
                <Text size="L400">@mentions & highlights</Text>
              </Box>
              {SPECIAL_MODES.map((mode) => (
                <MenuItem
                  key={mode.label}
                  size="300"
                  variant="Surface"
                  radii="300"
                  disabled={muted}
                  onClick={() => handleSpecialChange(mode.value)}
                  before={
                    <Icon
                      size="100"
                      src={getSpecialIcon(mode.value)}
                      filled={
                        roomOverride.specialMessages === mode.value ||
                        (!roomOverride.specialMessages && mode.value === undefined)
                      }
                    />
                  }
                >
                  <Text size="T300">{mode.label}</Text>
                </MenuItem>
              ))}
              <Box style={{ paddingTop: config.space.S100 }}>
                <Text size="L400">Room Overrides</Text>
              </Box>
              <MenuItem
                size="300"
                variant="Surface"
                radii="300"
                disabled={muted}
                onClick={toggleSuppressAtRoom}
                before={
                  <Icon
                    size="100"
                    src={roomOverride.suppressAtRoom ? Icons.Check : Icons.BellPing}
                    filled={roomOverride.suppressAtRoom}
                  />
                }
                after={
                  <Text size="T200" priority="300">
                    {roomOverride.suppressAtRoom ? 'On' : 'Off'}
                  </Text>
                }
              >
                <Text size="T300">Suppress @room</Text>
              </MenuItem>
              <MenuItem
                size="300"
                variant="Surface"
                radii="300"
                onClick={toggleMute}
                before={
                  <Icon
                    size="100"
                    src={roomOverride.muted ? Icons.BellMute : Icons.Bell}
                    filled={roomOverride.muted}
                  />
                }
                after={
                  <Text size="T200" priority="300">
                    {roomOverride.muted ? 'On' : 'Off'}
                  </Text>
                }
              >
                <Text size="T300">Mute Room</Text>
              </MenuItem>
              <Box direction="Column" gap="50" style={{ paddingTop: config.space.S100 }}>
                <Text size="T200" priority="300">
                  Regular: {regularLabel}
                </Text>
                <Text size="T200" priority="300">
                  Highlights: {specialLabel}
                </Text>
              </Box>
            </Box>
          </Menu>
        </FocusTrap>
      }
    >
      {children(handleOpenMenu, !!menuCords, false)}
    </PopOut>
  );
}
