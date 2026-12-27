import React from 'react';
import { Box, Text, config } from 'folds';
import { Slider } from '../../components/media/MediaControls';
import { SettingSwitch, SettingTile } from '../../components/setting-tile';
import type { Person } from '../../plugins/own-call/engine';
import * as css from './ownCall.css';

type PersonMenuProps = {
  person: Person;
  name: string;
  onHear: (heard: boolean, volume: number) => void;
};

/** What a press on somebody's tile opens: how they are heard here. */
export function PersonMenu({ person, name, onHear }: PersonMenuProps) {
  const { muted = false, volume = 1 } = person;
  return (
    <div className={css.Rows}>
      <Text size="L400" truncate>
        {name}
      </Text>
      <SettingTile
        title="Mute Only for Me"
        after={
          <SettingSwitch variant="Primary" value={muted} onChange={(on) => onHear(!on, volume)} />
        }
      />
      <SettingTile title="Participant Volume">
        <Box style={{ padding: `${config.space.S300} ${config.space.S100}` }} direction="Column">
          <Slider
            label="Participant Volume"
            value={volume}
            max={1}
            step={0.1}
            onChange={(to) => onHear(!muted, to)}
          />
        </Box>
      </SettingTile>
    </div>
  );
}
