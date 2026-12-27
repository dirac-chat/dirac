import React from 'react';
import { Box, Text, config } from 'folds';
import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import { Slider } from '../../components/media/MediaControls';
import { SettingSwitch, SettingTile } from '../../components/setting-tile';
import { useSetting } from '../../state/preferences';

type Switched = 'callOwnTile' | 'callReactions' | 'callWaitTimes' | 'callSounds' | 'callBlur';

function Switch({
  name,
  title,
  description,
}: {
  name: Switched;
  title: string;
  description?: string;
}) {
  const [on, setOn] = useSetting(name);
  return (
    <SettingTile
      title={title}
      description={description}
      after={<SettingSwitch variant="Primary" value={on} onChange={setOn} />}
    />
  );
}

/** How the screen of a call is. The switches follow the account, the volume is this device's. */
export function CallSettings({ onClose }: { onClose: () => void }) {
  const [volume, setVolume] = useSetting('callSoundsVolume');
  return (
    <DrawerOrModal open requestClose={onClose} scope="call-settings" label="Call Settings" dialog>
      <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
        <Box direction="Column" gap="100">
          <Text as="h2" size="H4">
            Call Settings
          </Text>
          <Text size="T200" priority="300">
            All settings except volume sync across your devices.
          </Text>
        </Box>
        <Switch
          name="callBlur"
          title="Blur My Background"
          description="Uses more battery. Parts of your background may still be visible."
        />
        <Switch
          name="callOwnTile"
          title="Show My Tile"
          description="Hiding your tile won’t turn off your camera."
        />
        <Switch name="callReactions" title="Show Emoji Reactions" />
        <Switch
          name="callWaitTimes"
          title="Show Wait Times"
          description="See how long each hand has been raised."
        />
        <Switch
          name="callSounds"
          title="Play Sound Effects"
          description="When someone joins, leaves, reacts or raises a hand. Turning this off won’t mute the ringing you hear when you call someone."
        />
        <SettingTile title="Sound Effects Volume">
          <Box style={{ padding: `${config.space.S300} ${config.space.S100}` }} direction="Column">
            <Slider
              label="Sound Effects Volume"
              value={volume}
              max={100}
              step={10}
              onChange={(to) => setVolume(Math.round(to))}
            />
          </Box>
        </SettingTile>
      </Box>
    </DrawerOrModal>
  );
}
