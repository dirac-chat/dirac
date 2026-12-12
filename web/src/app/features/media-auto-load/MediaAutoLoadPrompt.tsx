import React, { useCallback } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { Box, Button, Icon, Icons, Text, config } from 'folds';

import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import { MediaAutoLoadMode, settingsAtom } from '../../state/settings';
import { useSetSetting } from '../../state/hooks/settings';
import { usePromptTurn } from '../../state/surfacesAbove';
import {
  mediaAutoLoadPromptDismissedAtom,
  mediaAutoLoadPromptOpenAtom,
} from '../../state/firstRunPrompts';

/**
 * One-time prompt asking whether media should keep auto-loading on mobile data.
 *
 * Auto-load has always been on, which is the right default on a desktop but can
 * quietly eat a phone's data allowance. The Android shell is the only place
 * that can offer the middle answer — it is where the native metered-network
 * signal exists — so this is the only place the question is worth asking.
 *
 * Only "Wi-Fi only" and "Always" are offered: "Never" is a power-user choice
 * that lives in Settings, and putting it here would invite people to switch off
 * images without understanding they can still tap to load them. Until a choice
 * is made the behavior stays what it has always been (`always`).
 *
 * Mounted client-level (not per-room) so it is asked before the first room is
 * opened; renders nothing off Android or once a choice exists.
 */
export function MediaAutoLoadPrompt() {
  const setMediaAutoLoad = useSetSetting(settingsAtom, 'mediaAutoLoad');
  const setDecided = useSetSetting(settingsAtom, 'mediaAutoLoadDecided');
  const setDismissed = useSetAtom(mediaAutoLoadPromptDismissedAtom);
  // The same derived atom the encrypted link-preview prompt reads, so the two
  // can never disagree about whether this one is up — not even for one render.
  const open = usePromptTurn(useAtomValue(mediaAutoLoadPromptOpenAtom));

  const choose = useCallback(
    (value: MediaAutoLoadMode) => {
      setMediaAutoLoad(value);
      setDecided(true);
    },
    [setMediaAutoLoad, setDecided]
  );

  const dismiss = useCallback(() => setDismissed(true), [setDismissed]);

  if (!open) return null;

  return (
    <DrawerOrModal
      open
      requestClose={dismiss}
      scope="media-auto-load-prompt"
      modalSize="400"
      modalFlexHeight
    >
      <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
        <Box gap="200" alignItems="Center">
          <Icon src={Icons.Photo} size="400" />
          <Text size="H4">Load media automatically on mobile data?</Text>
        </Box>
        <Text size="T300" priority="300">
          Images and videos in your chats download as soon as they scroll into view. On mobile data
          — or a Wi-Fi hotspot your phone counts as mobile data — that can get through a lot of your
          allowance. Pick Wi-Fi only to hold them back there and load each one with a tap instead.
          You can change this anytime in Settings → Messages.
        </Text>
        <Box gap="200" justifyContent="End">
          <Button variant="Secondary" fill="Soft" radii="300" onClick={() => choose('always')}>
            <Text size="B400">Always</Text>
          </Button>
          <Button variant="Primary" radii="300" onClick={() => choose('unmetered')}>
            <Text size="B400">Wi-Fi only</Text>
          </Button>
        </Box>
      </Box>
    </DrawerOrModal>
  );
}
