import React, { MouseEventHandler, useCallback, useEffect, useState, useId } from 'react';
import { FocusTrap } from 'focus-trap-react';
import {
  Dialog,
  Overlay,
  OverlayBackdrop,
  Header,
  config,
  Box,
  Text,
  IconButton,
  Icon,
  Icons,
  color,
  Button,
  Spinner,
  Chip,
  RectCords,
} from 'folds';
import { Announced } from '../../../components/Announced';
import { OverlayCenter } from '../../../components/OverlayCenter';
import { DialogTrap } from '../../../components/DialogTrap';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { stopPropagation } from '../../../utils/keyboard';
import { useAlive } from '../../../hooks/useAlive';
import { useCommand } from '../../../../backend/hooks';
import { BackendError } from '../../../../backend/client';
import { getToday, getYesterday, timeDayMonYear, timeHourMinute } from '../../../utils/time';
import { DatePicker, TimePicker } from '../../../components/time-date';
import { useSetting, useTimeZone } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { PopOut } from '../../../components/popout';
import { Drawer } from '../../../components/drawer/Drawer';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { mobileOrTablet } from '../../../utils/user-agent';
import { DIALOG_START } from '../../../utils/dialogFocus';

type JumpToTimeProps = {
  roomId: string;
  onCancel: () => void;
  onSubmit: (eventId: string) => void;
};
export function JumpToTime({ roomId, onCancel, onSubmit }: JumpToTimeProps) {
  const id = useId();
  const command = useCommand();
  const alive = useAlive();

  // Days, and the times picked, are the chosen zone's.
  const timeZone = useTimeZone();
  const todayTs = getToday(timeZone);
  const yesterdayTs = getYesterday(timeZone);
  // The room began when it was created.
  const [createTs, setCreateTs] = useState(0);
  useEffect(() => {
    command('room.getState', { roomId, type: 'm.room.create', stateKey: '' })
      .then(([create]) => {
        const sent = (create as { origin_server_ts?: unknown } | undefined)?.origin_server_ts;
        if (alive() && typeof sent === 'number') setCreateTs(sent);
      })
      .catch(() => undefined);
  }, [command, roomId, alive]);
  const [ts, setTs] = useState(() => Date.now());

  const [hour24Clock] = useSetting(settingsAtom, 'hour24Clock');
  // In the date format chosen in Settings > General, as every date in the app.
  const [dateFormatString] = useSetting(settingsAtom, 'dateFormatString');
  // The event found is one the timeline shows a row for, by these settings.
  const [showHidden] = useSetting(settingsAtom, 'showHiddenEvents');
  const [hideMembership] = useSetting(settingsAtom, 'hideMembershipEvents');
  const [hideProfile] = useSetting(settingsAtom, 'hideNickAvatarEvents');

  const screenSize = useScreenSizeContext();
  const useDrawer = screenSize === ScreenSize.Mobile || mobileOrTablet();

  const [timePickerCords, setTimePickerCords] = useState<RectCords>();
  const [datePickerCords, setDatePickerCords] = useState<RectCords>();

  const handleTimePicker: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setTimePickerCords(evt.currentTarget.getBoundingClientRect());
  };
  const handleDatePicker: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setDatePickerCords(evt.currentTarget.getBoundingClientRect());
  };

  const handleToday = () => {
    setTs(todayTs < createTs ? createTs : todayTs);
  };
  const handleYesterday = () => {
    setTs(yesterdayTs < createTs ? createTs : yesterdayTs);
  };
  const handleBeginning = () => setTs(createTs);

  const [timestampState, timestampToEvent] = useAsyncCallback<string, BackendError, [number]>(
    useCallback(
      async (newTs) => {
        const result = await command('room.eventAt', {
          roomId,
          ts: newTs,
          rows: { showHidden, hideMembership, hideProfile },
        });
        return result.eventId;
      },
      [command, roomId, showHidden, hideMembership, hideProfile]
    )
  );

  const handleSubmit = () => {
    // The dialog shows the time to the minute: it means the minute's start.
    timestampToEvent(Math.max(createTs, ts - (ts % 60_000)))
      .then((eventId) => {
        if (alive()) {
          onSubmit(eventId);
        }
      })
      // The dialog says what went wrong.
      .catch(() => undefined);
  };

  const content = (
    <>
      <Header
        style={{
          padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
          borderBottomWidth: config.borderWidth.B300,
        }}
        variant="Surface"
        size="500"
      >
        <Box grow="Yes">
          <Text size="H4">Jump to Time</Text>
        </Box>
        <IconButton size="300" onClick={onCancel} radii="300" aria-label="Close">
          <Icon src={Icons.Cross} />
        </IconButton>
      </Header>
      <Box style={{ padding: config.space.S400 }} direction="Column" gap="500">
        <Box direction="Row" gap="300">
          <Box direction="Column" gap="100">
            <Text id={`${id}time`} size="L400" priority="400">
              Time
            </Text>
            <Box gap="100" alignItems="Center">
              <Chip
                size="500"
                variant="Surface"
                fill="None"
                outlined
                radii="300"
                id={`${id}timeButton`}
                aria-labelledby={`${id}time ${id}timeButton`}
                aria-pressed={!!timePickerCords}
                after={<Icon size="50" src={Icons.ChevronBottom} />}
                onClick={handleTimePicker}
              >
                <Text size="B300">{timeHourMinute(ts, hour24Clock, timeZone)}</Text>
              </Chip>
              <PopOut
                anchor={timePickerCords}
                offset={5}
                position="Bottom"
                align="Center"
                content={
                  <FocusTrap
                    focusTrapOptions={{
                      initialFocus: false,
                      onDeactivate: () => setTimePickerCords(undefined),
                      clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
                      allowOutsideClick: drawerAwareAllowOutsideClick,
                      isKeyForward: (evt: KeyboardEvent) =>
                        evt.key === 'ArrowDown' || evt.key === 'ArrowRight',
                      isKeyBackward: (evt: KeyboardEvent) =>
                        evt.key === 'ArrowUp' || evt.key === 'ArrowLeft',
                      escapeDeactivates: stopPropagation,
                    }}
                  >
                    <TimePicker min={createTs} max={Date.now()} value={ts} onChange={setTs} />
                  </FocusTrap>
                }
              />
            </Box>
          </Box>
          <Box direction="Column" gap="100">
            <Text id={`${id}date`} size="L400" priority="400">
              Date
            </Text>
            <Box gap="100" alignItems="Center">
              <Chip
                size="500"
                variant="Surface"
                fill="None"
                outlined
                radii="300"
                id={`${id}dateButton`}
                aria-labelledby={`${id}date ${id}dateButton`}
                aria-pressed={!!datePickerCords}
                after={<Icon size="50" src={Icons.ChevronBottom} />}
                onClick={handleDatePicker}
              >
                <Text size="B300">{timeDayMonYear(ts, dateFormatString, timeZone)}</Text>
              </Chip>
              <PopOut
                anchor={datePickerCords}
                offset={5}
                position="Bottom"
                align="Center"
                content={
                  <FocusTrap
                    focusTrapOptions={{
                      initialFocus: false,
                      onDeactivate: () => setDatePickerCords(undefined),
                      clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
                      allowOutsideClick: drawerAwareAllowOutsideClick,
                      isKeyForward: (evt: KeyboardEvent) =>
                        evt.key === 'ArrowDown' || evt.key === 'ArrowRight',
                      isKeyBackward: (evt: KeyboardEvent) =>
                        evt.key === 'ArrowUp' || evt.key === 'ArrowLeft',
                      escapeDeactivates: stopPropagation,
                    }}
                  >
                    <DatePicker min={createTs} max={Date.now()} value={ts} onChange={setTs} />
                  </FocusTrap>
                }
              />
            </Box>
          </Box>
        </Box>
        <Box direction="Column" gap="100">
          <Text size="L400">Preset</Text>
          <Box gap="200">
            {createTs < todayTs && (
              <Chip
                variant={ts === todayTs ? 'Success' : 'SurfaceVariant'}
                radii="Pill"
                aria-pressed={ts === todayTs}
                onClick={handleToday}
              >
                <Text size="B300">Today</Text>
              </Chip>
            )}
            {createTs < yesterdayTs && (
              <Chip
                variant={ts === yesterdayTs ? 'Success' : 'SurfaceVariant'}
                radii="Pill"
                aria-pressed={ts === yesterdayTs}
                onClick={handleYesterday}
              >
                <Text size="B300">Yesterday</Text>
              </Chip>
            )}
            <Chip
              variant={ts === createTs ? 'Success' : 'SurfaceVariant'}
              radii="Pill"
              aria-pressed={ts === createTs}
              onClick={handleBeginning}
            >
              <Text size="B300">Beginning</Text>
            </Chip>
          </Box>
        </Box>
        <Announced>
          {timestampState.status === AsyncStatus.Error && (
            <Text style={{ color: color.Critical.Main }} size="T300">
              {timestampState.error.message}
            </Text>
          )}
        </Announced>
        <Button
          {...DIALOG_START}
          type="submit"
          variant="Primary"
          before={
            timestampState.status === AsyncStatus.Loading ? (
              <Spinner fill="Solid" variant="Primary" size="200" />
            ) : undefined
          }
          aria-disabled={
            timestampState.status === AsyncStatus.Loading ||
            timestampState.status === AsyncStatus.Success
          }
          onClick={handleSubmit}
        >
          <Text size="B400">Open Timeline</Text>
        </Button>
      </Box>
    </>
  );

  if (useDrawer) {
    return (
      <Drawer open requestClose={onCancel} scope="jump-to-time" label="Jump to Time">
        {content}
      </Drawer>
    );
  }

  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <DialogTrap
          requestClose={onCancel}
          focusTrapOptions={{
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
          }}
        >
          <Dialog variant="Surface">{content}</Dialog>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}
