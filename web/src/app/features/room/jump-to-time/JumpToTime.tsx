import React, { useEffect, useId, useRef, useState } from 'react';
import {
  Box,
  Button,
  Chip,
  Dialog,
  Header,
  Icon,
  IconButton,
  Icons,
  RectCords,
  Spinner,
  Text,
  color,
  config,
} from 'folds';
import { useCommand } from '../../../../backend/hooks';
import { StateEvent } from '../../../../types/matrix/room';
import { Announced } from '../../../components/Announced';
import { DrawerOrModal } from '../../../components/drawer/DrawerOrModal';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { PopOut } from '../../../components/popout';
import { useAlive } from '../../../hooks/useAlive';
import { useFrameAsOpened } from '../../../hooks/useFrameAsOpened';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { useSetting, useTimeZone } from '../../../state/preferences';
import { DIALOG_START } from '../../../utils/dialogFocus';
import { getToday, getYesterday, timeDayMonYear, timeHourMinute } from '../../../utils/time';
import { mobileOrTablet } from '../../../utils/user-agent';
import { useAct } from '../../preferences/useAct';
import { MomentPicker } from './MomentPicker';
import { Column, dateColumns, startOf, timeColumns, within } from './pickMoment';
import * as css from './jumpToTime.css';

/**
 * When the room was created, once that is known. Whoever made the room wrote
 * it, on a homeserver of their own: it counts as a time from 1970 to now.
 */
const useBeginning = (roomId: string, now: number): number => {
  const command = useCommand();
  const [created, setCreated] = useState(0);
  useEffect(() => {
    let gone = false;
    command('room.getState', { roomId, type: StateEvent.RoomCreate, stateKey: '' })
      .then(([event]) => {
        const ts = (event as { origin_server_ts?: unknown } | undefined)?.origin_server_ts;
        if (!gone && typeof ts === 'number') setCreated(ts);
      })
      // The room can be looked through all the same.
      .catch(() => undefined);
    return () => {
      gone = true;
    };
  }, [command, roomId]);
  return within(created, { min: 0, max: now });
};

/** A part of the moment, with the picker that changes it. */
function PickButton({
  name,
  shown,
  columns,
  onPick,
}: {
  name: string;
  shown: string;
  columns: () => Column[];
  onPick: (moment: number) => void;
}) {
  const [anchor, setAnchor] = useState<RectCords>();
  return (
    <Box direction="Column" gap="100">
      <Text size="L400" priority="400">
        {name}
      </Text>
      <PopOut
        anchor={anchor}
        offset={5}
        position="Bottom"
        align="Center"
        content={
          <MomentPicker
            columns={anchor ? columns() : []}
            onPick={onPick}
            onClose={() => setAnchor(undefined)}
          />
        }
      >
        <Chip
          type="button"
          size="500"
          variant="Surface"
          fill="None"
          outlined
          radii="300"
          aria-label={`${name} ${shown}`}
          aria-pressed={!!anchor}
          after={<Icon size="50" src={Icons.ChevronBottom} />}
          onClick={(evt) => setAnchor(evt.currentTarget.getBoundingClientRect())}
        >
          <Text size="B300">{shown}</Text>
        </Chip>
      </PopOut>
    </Box>
  );
}

type JumpToTimeProps = {
  roomId: string;
  onCancel: () => void;
  /** Given the first message from the chosen time on. */
  onSubmit: (eventId: string) => void;
};

function JumpToTimeForm({
  roomId,
  onCancel,
  onSubmit,
  titleId,
}: JumpToTimeProps & { titleId: string }) {
  const command = useCommand();
  const alive = useAlive();
  const looking = useAct();
  const presetsId = useId();
  const [hour24Clock] = useSetting('clock24');
  const [dateFormat] = useSetting('dateFormat');
  const [showHidden] = useSetting('showHiddenEvents');
  const [showMembership] = useSetting('showMembership');
  const [showProfile] = useSetting('showProfileChanges');
  const zone = useTimeZone();

  const [openedAt] = useState(Date.now);
  const beginning = useBeginning(roomId, openedAt);
  const range = { min: beginning, max: Math.max(Date.now(), openedAt) };
  const [picked, setPicked] = useState(openedAt);
  const chosen = within(picked, range);

  const latest = useRef(chosen);
  latest.current = chosen;
  const pick = (moment: number) => {
    setPicked(moment);
    looking.clear();
  };

  const presets = [
    { name: 'Today', moment: getToday(zone) },
    { name: 'Yesterday', moment: getYesterday(zone) },
  ].filter(({ moment }) => beginning < moment);
  presets.push({ name: 'Beginning', moment: beginning });

  const jump = async () => {
    const asked = chosen;
    const done = await looking.run(async () => {
      const { eventId } = await command('room.eventAt', {
        roomId,
        ts: startOf(asked, range),
        rows: { showHidden, hideMembership: !showMembership, hideProfile: !showProfile },
      });
      if (alive()) onSubmit(eventId);
    });
    // Another time was chosen meanwhile: it has not failed.
    if (!done && alive() && latest.current !== asked) looking.clear();
  };

  return (
    <>
      <Header className={css.Head} variant="Surface" size="500">
        <Box grow="Yes">
          <Text as="h2" id={titleId} size="H4">
            Jump to Time
          </Text>
        </Box>
        <IconButton type="button" size="300" radii="300" aria-label="Close" onClick={onCancel}>
          <Icon src={Icons.Cross} />
        </IconButton>
      </Header>
      <Box direction="Column" gap="500" style={{ padding: config.space.S400 }}>
        <Box gap="300">
          <PickButton
            name="Time"
            shown={timeHourMinute(chosen, hour24Clock, zone)}
            columns={() => timeColumns(chosen, range, zone, hour24Clock)}
            onPick={pick}
          />
          <PickButton
            name="Date"
            shown={timeDayMonYear(chosen, dateFormat, zone)}
            columns={() => dateColumns(chosen, range, zone)}
            onPick={pick}
          />
        </Box>
        <Box direction="Column" gap="100" role="group" aria-labelledby={presetsId}>
          <Text id={presetsId} size="L400">
            Preset
          </Text>
          <Box gap="200">
            {presets.map(({ name, moment }) => (
              <Chip
                key={name}
                type="button"
                variant={chosen === moment ? 'Success' : 'SurfaceVariant'}
                radii="Pill"
                aria-pressed={chosen === moment}
                onClick={() => pick(moment)}
              >
                <Text size="B300">{name}</Text>
              </Chip>
            ))}
          </Box>
        </Box>
        <Announced>
          {looking.problem && (
            <Text size="T300" style={{ color: color.Critical.Main }}>
              {looking.problem}
            </Text>
          )}
        </Announced>
        <Button
          type="button"
          variant="Primary"
          // It keeps the focus while it looks.
          aria-disabled={looking.busy || undefined}
          before={looking.busy ? <Spinner size="200" variant="Primary" fill="Solid" /> : undefined}
          onClick={jump}
          {...DIALOG_START}
        >
          <Text size="B400">Open Timeline</Text>
        </Button>
      </Box>
    </>
  );
}

/** Asks for a day and a time, and finds the first message from then on. */
export function JumpToTime(props: JumpToTimeProps) {
  const { onCancel } = props;
  const titleId = useId();
  const sheet = useFrameAsOpened(useScreenSizeContext() === ScreenSize.Mobile || mobileOrTablet());
  const form = <JumpToTimeForm {...props} titleId={titleId} />;
  return (
    <DrawerOrModal
      open
      desktopContent
      scope="jump-to-time"
      label="Jump to Time"
      requestClose={onCancel}
      focusTrapOptions={{
        clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
        allowOutsideClick: drawerAwareAllowOutsideClick,
      }}
    >
      {sheet ? (
        form
      ) : (
        <Dialog variant="Surface" role="dialog" aria-modal aria-labelledby={titleId}>
          {form}
        </Dialog>
      )}
    </DrawerOrModal>
  );
}
