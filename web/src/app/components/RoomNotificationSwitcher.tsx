import React, { MouseEventHandler, ReactNode, useId, useState } from 'react';
import { Box, Line, MenuItem, RectCords, Switch, Text, config, toRem } from 'folds';
import type {
  RegularNotificationLevel,
  RoomNotificationOverride,
  SpecialNotificationLevel,
} from '../notifications/types';
import { useRoomNotificationOverride } from '../hooks/useNotificationSettings';
import { useSetting } from '../state/preferences';
import { useSetRoomNotificationOverrides } from '../state/hooks/roomNotificationOverrides';
import { NavMenu } from './nav';

type Choice<T> = { level: T | undefined; name: string };

const REGULAR: Choice<RegularNotificationLevel>[] = [
  { level: undefined, name: 'Default' },
  { level: 'notify_loud', name: 'Notify Loud' },
  { level: 'notify_silent', name: 'Notify Silent' },
  { level: 'show_unread', name: 'Show Unread' },
  { level: 'ignore', name: 'Ignore' },
];

const SPECIAL: Choice<SpecialNotificationLevel>[] = [
  { level: undefined, name: 'Default' },
  { level: 'notify_loud', name: 'Notify Loud' },
  { level: 'notify_silent', name: 'Notify Silent' },
  { level: 'show_ping', name: 'Show Ping' },
  { level: 'disable', name: 'Disable' },
];

const wordsPadding = { padding: `${config.space.S100} ${config.space.S300}` };

function Group({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <Box
      role="group"
      aria-labelledby={id}
      direction="Column"
      gap="100"
      style={{ padding: config.space.S100 }}
    >
      <Text id={id} size="L400" priority="300" style={wordsPadding}>
        {title}
      </Text>
      {children}
    </Box>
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
  // A level of another version of the app counts as the default.
  const chosen = choices.find(({ level }) => level === value) ?? choices[0];
  return (
    <Group title={title}>
      {choices.map((choice) => (
        <MenuItem
          key={choice.name}
          size="300"
          radii="300"
          disabled={disabled}
          aria-current={choice === chosen}
          onClick={() => onChange(choice.level)}
        >
          <Text as="span" size="T300" truncate style={{ flexGrow: 1 }}>
            {choice === chosen ? <b>{choice.name}</b> : choice.name}
          </Text>
        </MenuItem>
      ))}
    </Group>
  );
}

type OverrideProps = {
  name: string;
  value: boolean;
  disabled?: boolean;
  onChange: (on: boolean) => void;
};
function Override({ name, value, disabled, onChange }: OverrideProps) {
  const id = useId();
  return (
    <Box
      alignItems="Center"
      gap="200"
      style={{ minHeight: toRem(32), padding: `0 ${config.space.S200} 0 ${config.space.S300}` }}
    >
      <Text id={id} size="T300" truncate style={{ flexGrow: 1 }}>
        {name}
      </Text>
      <Switch
        variant="Primary"
        aria-labelledby={id}
        value={value}
        disabled={disabled}
        onChange={onChange}
      />
    </Box>
  );
}

function RoomNotifications({ roomId }: { roomId: string }) {
  const own = useRoomNotificationOverride(roomId);
  const setOverrides = useSetRoomNotificationOverrides();
  const [synced] = useSetting('syncRoomLevels');
  const muted = own.muted === true;
  const change = (patch: Partial<RoomNotificationOverride>) =>
    setOverrides({ type: 'UPDATE', roomId, updater: (now) => ({ ...now, ...patch }) });

  return (
    <>
      <Choices
        title="Regular Messages"
        choices={REGULAR}
        value={own.regularMessages}
        disabled={muted}
        onChange={(regularMessages) => change({ regularMessages })}
      />
      <Line variant="Surface" size="300" />
      <Choices
        title="@mentions & highlights"
        choices={SPECIAL}
        value={own.specialMessages}
        disabled={muted}
        onChange={(specialMessages) => change({ specialMessages })}
      />
      <Line variant="Surface" size="300" />
      <Group title="Room Overrides">
        <Override
          name="Suppress @room"
          value={own.suppressAtRoom === true}
          disabled={muted}
          onChange={(on) => change({ suppressAtRoom: on || undefined })}
        />
        <Override
          name="Mute Room"
          value={muted}
          onChange={(on) => change({ muted: on || undefined })}
        />
        {!synced && (
          <Text size="T200" priority="300" style={wordsPadding}>
            Applies to this device only
          </Text>
        )}
      </Group>
    </>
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
      cords={cords}
      onClose={() => setCords(undefined)}
      position="Right"
      align="Start"
      offset={5}
      width={220}
      menu={<RoomNotifications roomId={roomId} />}
    >
      {children((evt) => setCords(evt.currentTarget.getBoundingClientRect()), !!cords)}
    </NavMenu>
  );
}
