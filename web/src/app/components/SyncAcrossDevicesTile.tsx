import React, { ReactNode, useCallback, useState } from 'react';
import { Box, Button, Icon, Icons, Text, config } from 'folds';

import { SettingTile, SettingSwitch } from './setting-tile';
import { DrawerOrModal } from './drawer/DrawerOrModal';
import { SyncJoinPromptContent } from './SyncJoinPromptContent';
import { SyncController } from '../state/accountDataMirror';
import { SyncPromptCopy } from '../state/syncAcrossDevices';
import { DIALOG_START } from '../utils/dialogFocus';

type SyncAcrossDevicesTileProps = {
  title?: string;
  description: ReactNode;
  controller: SyncController;
  copy: SyncPromptCopy;
  /**
   * Unique per feature. Scopes the prompts' Android back-gesture history so a
   * back press closes the sheet instead of popping the settings page under it.
   */
  scope: string;
  /**
   * Optional line under the description, for a feature that wants to say how
   * much this switch covers — so the prompt's numbers are not a surprise.
   */
  footer?: ReactNode;
};

/**
 * The one "Sync Across Devices" switch, shared by every feature that mirrors
 * itself through account data.
 *
 * The `Switch` is controlled and never flips on its own: tapping it opens the
 * matching prompt, and only a button in that prompt changes the setting. Any
 * other dismissal — backdrop, Escape, drag, Android back — is a cancel and
 * leaves the switch where it was, so there is no dismiss-means-default. The
 * "on" prompt is skipped only when there is nothing to lose.
 */
export function SyncAcrossDevicesTile({
  title = 'Sync Across Devices',
  description,
  controller,
  copy,
  scope,
  footer,
}: SyncAcrossDevicesTileProps) {
  const [prompt, setPrompt] = useState<'join' | 'leave' | null>(null);
  // `pending-join` means the switch is on and this device is waiting for an
  // answer, so it reads as on — which is also exactly the stored setting.
  const pendingJoin = controller.status === 'pending-join';
  const enabled = controller.status !== 'off';

  const closePrompt = useCallback(() => setPrompt(null), []);

  const handleSwitch = () => {
    if (pendingJoin) {
      // The question this device is already sitting on. Someone who dismissed
      // the startup prompt answers it here — a leave prompt would be the wrong
      // one, and would leave the join question unanswerable from Settings.
      setPrompt('join');
      return;
    }
    if (enabled) {
      // Always asked: the point is as much to explain what stops as to offer
      // the choice. Leaving never reads the account, so it needs no gate.
      setPrompt('leave');
      return;
    }
    // Joining reads the account's picture, which is only trustworthy once the
    // first live sync has landed.
    if (!controller.ready) return;
    if (!controller.needsJoinPrompt()) {
      controller.join('remote').catch(() => undefined);
      return;
    }
    setPrompt('join');
  };

  const handleLeave = (keep: 'current' | 'none') => {
    controller.leave(keep);
    setPrompt(null);
  };

  return (
    <>
      <SettingTile
        title={title}
        description={description}
        after={
          <SettingSwitch
            variant="Primary"
            value={enabled}
            onChange={handleSwitch}
            // Only joining waits for the first live sync; leaving is always
            // allowed, so an on switch never looks dead.
            disabled={!controller.ready && !enabled}
          />
        }
      >
        {footer}
      </SettingTile>
      {prompt === 'join' && (
        <DrawerOrModal
          open
          requestClose={closePrompt}
          scope={`${scope}-sync-join`}
          modalSize="400"
          modalFlexHeight
        >
          <SyncJoinPromptContent
            controller={controller}
            copy={copy}
            lead={pendingJoin ? copy.joinLead : undefined}
            onDone={closePrompt}
          />
        </DrawerOrModal>
      )}
      {prompt === 'leave' && (
        <DrawerOrModal
          open
          requestClose={closePrompt}
          scope={`${scope}-sync-leave`}
          modalSize="400"
          modalFlexHeight
        >
          <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
            <Box gap="200" alignItems="Center">
              <Icon src={Icons.Monitor} size="400" />
              <Text size="H4">{copy.leaveTitle}</Text>
            </Box>
            <Box direction="Column" gap="200">
              <Text size="T300" priority="300">
                {copy.leaveBody}
              </Text>
              <Text size="T200" priority="400">
                {`“${copy.startFreshLabel}” ${copy.startFreshNote}`}
              </Text>
            </Box>
            <Box gap="200" justifyContent="End">
              <Button
                variant="Secondary"
                fill="Soft"
                radii="300"
                onClick={() => handleLeave('none')}
              >
                <Text size="B400">{copy.startFreshLabel}</Text>
              </Button>
              <Button
                {...DIALOG_START}
                variant="Primary"
                radii="300"
                onClick={() => handleLeave('current')}
              >
                <Text size="B400">{copy.keepCurrentLabel}</Text>
              </Button>
            </Box>
          </Box>
        </DrawerOrModal>
      )}
    </>
  );
}
