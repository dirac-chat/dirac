import React, { ComponentProps, MouseEventHandler, ReactNode, useState } from 'react';
import { Box, Icon, IconSrc, Icons, Line, RectCords, Text, config } from 'folds';
import type {
  RegularNotificationLevel,
  RoomNotificationOverride,
  SpecialNotificationLevel,
} from '../notifications/types';
import { useRoomNotificationOverride } from '../hooks/useNotificationSettings';
import { getRoomNotificationModeIcon } from '../hooks/useRoomsNotificationPreferences';
import { useSetRoomNotificationOverrides } from '../state/hooks/roomNotificationOverrides';
import { useRoomNotificationSyncController } from '../state/hooks/roomNotificationSync';
import { NavMenu, NavMenuItem } from './nav';

type Choice<T> = { level: T | undefined; name: string; icon: IconSrc };

const REGULAR: Choice<RegularNotificationLevel>[] = (
  [
    [undefined, 'Default'],
    ['notify_loud', 'Notify Loud'],
    ['notify_silent', 'Notify Silent'],
    ['show_unread', 'Show Unread'],
    ['ignore', 'Ignore'],
  ] as const
).map(([level, name]) => ({
  level,
  name,
  icon: getRoomNotificationModeIcon(level ?? 'default'),
}));

const SPECIAL: Choice<SpecialNotificationLevel>[] = [
  { level: undefined, name: 'Default', icon: Icons.Bell },
  { level: 'notify_loud', name: 'Notify Loud', icon: Icons.BellRing },
  { level: 'notify_silent', name: 'Notify Silent', icon: Icons.Bell },
  { level: 'show_ping', name: 'Show Ping', icon: Icons.BellPing },
  { level: 'disable', name: 'Disable', icon: Icons.BellMute },
];

function Title({ children }: { children: string }) {
  return (
    <Text size="T200" priority="300" align="Center" style={{ padding: `${config.space.S100} 0` }}>
      {children}
    </Text>
  );
}

type OptionProps = Omit<ComponentProps<typeof NavMenuItem>, 'icon' | 'iconFirst' | 'children'> & {
  name: string;
  icon: IconSrc;
  /** Whether it is what the room has: bold, with its icon filled. */
  on: boolean;
};
function Option({ name, icon, on, ...props }: OptionProps) {
  return (
    <NavMenuItem iconFirst icon={<Icon size="100" src={icon} filled={on} />} {...props}>
      {on ? <b>{name}</b> : name}
    </NavMenuItem>
  );
}

type ChoicesProps<T> = {
  title: string;
  choices: Choice<T>[];
  value: T | undefined;
  disabled: boolean;
  onChange: (level: T | undefined) => void;
};
function Choices<T extends string>({ title, choices, value, disabled, onChange }: ChoicesProps<T>) {
  return (
    <>
      <Title>{title}</Title>
      <Box role="group" aria-label={title} direction="Column" gap="100">
        {choices.map(({ level, name, icon }) => {
          const on = level === (value || undefined);
          return (
            <Option
              key={name}
              name={name}
              icon={icon}
              on={on}
              aria-current={on}
              disabled={disabled}
              onClick={() => onChange(level)}
            />
          );
        })}
      </Box>
    </>
  );
}

function RoomNotifications({ roomId }: { roomId: string }) {
  const { regularMessages, specialMessages, ...own } = useRoomNotificationOverride(roomId);
  const setOverrides = useSetRoomNotificationOverrides();
  // Until it is said whether this device joins the others, it is on its own.
  const { status } = useRoomNotificationSyncController();
  const alone = status === 'off' || status === 'pending-join';
  const muted = own.muted === true;
  const silent = own.suppressAtRoom === true;
  const change = (patch: (now: RoomNotificationOverride) => Partial<RoomNotificationOverride>) =>
    setOverrides({ type: 'UPDATE', roomId, updater: (now) => ({ ...now, ...patch(now) }) });

  return (
    <Box direction="Column" gap="100" style={{ padding: config.space.S100, minWidth: 220 }}>
      <Choices
        title="Regular Messages"
        choices={REGULAR}
        value={regularMessages}
        disabled={muted}
        onChange={(level) => change(() => ({ regularMessages: level }))}
      />
      <Line variant="Surface" size="300" />
      <Choices
        title="@mentions & highlights"
        choices={SPECIAL}
        value={specialMessages}
        disabled={muted}
        onChange={(level) => change(() => ({ specialMessages: level }))}
      />
      <Line variant="Surface" size="300" />
      <Title>Room Overrides</Title>
      <Option
        name="Suppress @room"
        icon={silent ? Icons.Check : Icons.BellPing}
        on={silent}
        role="switch"
        aria-checked={silent}
        disabled={muted}
        onClick={() => change((now) => ({ suppressAtRoom: now.suppressAtRoom ? undefined : true }))}
      />
      <Option
        name="Mute Room"
        icon={muted ? Icons.BellMute : Icons.Bell}
        on={muted}
        role="switch"
        aria-checked={muted}
        onClick={() => change((now) => ({ muted: now.muted ? undefined : true }))}
      />
      {alone && (
        <Text
          size="T200"
          priority="300"
          style={{ padding: `0 ${config.space.S200} ${config.space.S100}` }}
        >
          Applies to this device only
        </Text>
      )}
    </Box>
  );
}

type RoomNotificationModeSwitcherProps = {
  roomId: string;
  children: (handleOpen: MouseEventHandler<HTMLButtonElement>, opened: boolean) => ReactNode;
};
/** What a room notifies of, in a menu beside the button that `children` give. */
export function RoomNotificationModeSwitcher({
  roomId,
  children,
}: RoomNotificationModeSwitcherProps) {
  const [cords, setCords] = useState<RectCords>();

  return (
    <NavMenu
      nested
      cords={cords}
      onClose={() => setCords(undefined)}
      position="Right"
      align="Start"
      offset={5}
      menu={<RoomNotifications roomId={roomId} />}
    >
      {children((evt) => setCords(evt.currentTarget.getBoundingClientRect()), !!cords)}
    </NavMenu>
  );
}
