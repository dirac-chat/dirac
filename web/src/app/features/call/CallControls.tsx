import React, { useState } from 'react';
import { Box, Icon, IconButton, Icons, Line, MenuItem, Text, color } from 'folds';
import { useAtom, useSetAtom } from 'jotai';
import { Announced } from '../../components/Announced';
import { SequenceCard } from '../../components/sequence-card';
import type { CallEmbed } from '../../plugins/call';
import { useCallControlState } from '../../plugins/call/hooks';
import { callChatAtom, callRowAtom } from '../../state/callEmbed';
import { CallMenu } from './CallMenu';
import { CallOutputButton } from './CallOutputButton';
import { CallIconButton, EndButton, PictureButtons, SoundButtons } from './callButtons';
import * as css from './call.css';

/** Opens or closes the messages of the call's room beside the call. */
export function CallChatButton() {
  const [open, setOpen] = useAtom(callChatAtom);
  return (
    <CallIconButton
      icon={Icons.Message}
      label={open ? 'Close Chat' : 'Open Chat'}
      filled={open}
      variant={open ? 'Success' : 'Surface'}
      onClick={() => setOpen(!open)}
    />
  );
}

/** What else Element Call can do. */
function CallOptions({ callEmbed: { control } }: { callEmbed: CallEmbed }) {
  // Element Call may change it by itself, also while the menu is open.
  const { spotlight } = useCallControlState(control);
  const options: [string, () => void][] = [
    spotlight
      ? ['Grid View', () => control.setLayout('grid')]
      : ['Spotlight View', () => control.setLayout('spotlight')],
    ['Reactions', () => control.openReactions()],
    ['Settings', () => control.openSettings()],
  ];

  return (
    <CallMenu
      align="Center"
      button={(open, press) => (
        <IconButton
          type="button"
          aria-label="Call options"
          aria-pressed={open}
          onClick={press}
          outlined
          fill="Soft"
          variant="Surface"
          size="400"
          radii="400"
        >
          <Icon src={Icons.VerticalDots} size="400" />
        </IconButton>
      )}
    >
      {(close) =>
        options.map(([name, act], index) => (
          <MenuItem
            // The first keeps its place, whichever of its two names it has.
            key={index === 0 ? 'layout' : name}
            type="button"
            size="300"
            radii="300"
            variant="Surface"
            onClick={() => {
              act();
              close();
            }}
          >
            <Text truncate size="B300">
              {name}
            </Text>
          </MenuItem>
        ))
      }
    </CallMenu>
  );
}

/** Buttons that belong together. */
const group = (...buttons: React.ReactElement[]) => (
  <Box shrink="No" gap="200" alignItems="Center">
    {React.Children.toArray(buttons)}
  </Box>
);

const divider = (
  <Line className={css.WideLine} direction="Vertical" size="300" variant="SurfaceVariant" />
);

/** The strip of buttons under the screen of a running call. */
export function CallControls({ callEmbed }: { callEmbed: CallEmbed }) {
  /** Said when the sound could not go where the user wanted it. */
  const [notSwitched, setNotSwitched] = useState<string>();
  const setRow = useSetAtom(callRowAtom);
  return (
    <Box
      className={css.Foot}
      direction="Column"
      gap="200"
      alignItems="Center"
      justifyContent="Center"
    >
      <Announced>
        {notSwitched && (
          <Text size="T300" align="Center" style={{ color: color.Warning.Main }}>
            {notSwitched}
          </Text>
        )}
      </Announced>
      <SequenceCard
        ref={setRow}
        className={css.Strip}
        variant="SurfaceVariant"
        radii="500"
        gap="400"
        justifyContent="SpaceBetween"
        alignItems="Center"
      >
        <Box className={css.StripHalf} gap="400" alignItems="Center">
          {group(<SoundButtons callEmbed={callEmbed} />)}
          {divider}
          {group(
            <PictureButtons callEmbed={callEmbed} />,
            <CallOutputButton control={callEmbed.control} onFailure={setNotSwitched} />
          )}
        </Box>
        {divider}
        <Box className={css.StripHalf} gap="400" alignItems="Center">
          {group(<CallChatButton />, <CallOptions callEmbed={callEmbed} />)}
          <EndButton callEmbed={callEmbed} />
        </Box>
      </SequenceCard>
    </Box>
  );
}
