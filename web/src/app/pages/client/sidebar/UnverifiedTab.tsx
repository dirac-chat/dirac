import React, { useEffect, useState } from 'react';
import { Badge, color, Icon, Icons, Text } from 'folds';
import {
  SidebarAvatar,
  SidebarItem,
  SidebarItemBadge,
  SidebarItemTooltip,
} from '../../../components/sidebar';
import * as css from './UnverifiedTab.css';
import { useAccount, useStreamItems, useStreamValue } from '../../../../backend/hooks';
import { SettingsModal } from '../../../components/SettingsModal';
import { Settings, SettingsPages } from '../../../features/settings';
import {
  DamagedIdentityNotice,
  MessageKeysDialog,
  SetUpRecovery,
  UnverifiedNotice,
  VerifyWithRecovery,
} from '../../../features/recovery/RecoveryDialogs';
import {
  RecoveryNeed,
  recoveryNeed,
  unverifiedOtherDevices,
} from '../../../features/recovery/recoveryNeed';
import { useMessageKeys } from '../../../features/recovery/MessageKeysProvider';

// A fresh login takes a moment to give a new account its identity; the device
// is unverified until then, and nobody should be told about that.
const SETTLE_MS = 10_000;

const TOOLTIP: Record<RecoveryNeed, string> = {
  damaged: 'Damaged Identity',
  verify: 'Unverified Device',
  unverified: 'Unverified Device',
  setup: 'Set Up Recovery',
};

/**
 * Once this device needs nothing, points to the other devices of the account
 * that are not verified, with their count, and opens Settings > Devices.
 */
function UnverifiedOthersTab({ account }: { account: string | undefined }) {
  const devices = useStreamItems('devices', {}, account);
  const count = unverifiedOtherDevices(devices);
  const [settings, setSettings] = useState(false);
  const closeSettings = () => setSettings(false);
  return (
    <>
      {count > 0 && (
        <SidebarItem
          active={settings}
          as="button"
          type="button"
          data-testid="unverified-devices-tab"
          data-count={count}
          onClick={() => setSettings(true)}
        >
          <SidebarItemTooltip tooltip="Unverified Devices">
            {(triggerRef) => (
              <SidebarAvatar className={css.UnverifiedOtherAvatar} ref={triggerRef} outlined>
                <Icon style={{ color: color.Warning.Main }} src={Icons.ShieldUser} />
              </SidebarAvatar>
            )}
          </SidebarItemTooltip>
          <SidebarItemBadge hasCount>
            <Badge variant="Warning" size="400" fill="Solid" radii="Pill" outlined={false}>
              <Text as="span" size="L400">
                {count}
              </Text>
            </Badge>
          </SidebarItemBadge>
        </SidebarItem>
      )}
      {settings && (
        <SettingsModal requestClose={closeSettings}>
          <Settings initialPage={SettingsPages.DevicesPage} requestClose={closeSettings} />
        </SettingsModal>
      )}
    </>
  );
}

/**
 * Appears in the sidebar while this device cannot read the account's
 * encrypted history, or while the account has no recovery to fall back on;
 * otherwise, while other devices of the account are not verified.
 */
export function UnverifiedTab() {
  const account = useAccount();
  const session = useStreamValue('session', {}, account);
  const current = recoveryNeed(session);
  const { status: keys } = useMessageKeys();

  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (current !== 'unverified') {
      setSettled(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setSettled(true), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [account, current]);
  const need = keys ? 'keys' : current === 'unverified' && !settled ? undefined : current;

  // The dialog outlives the need: setting recovery up ends the need while
  // the dialog is still showing the key.
  const [dialog, setDialog] = useState<RecoveryNeed | 'keys' | 'devices'>();
  // The first setup makes the device verified while its dialog still has
  // the new key to show: it stays until the user is done with it.
  const [settingUp, setSettingUp] = useState(false);
  const close = () => {
    setDialog(undefined);
    setSettingUp(false);
  };

  const critical = need !== 'setup' && need !== 'keys';
  let label = need && need !== 'keys' ? TOOLTIP[need] : undefined;
  if (need === 'keys') {
    label =
      keys === 'stalled' || keys === 'failed'
        ? 'Device Verified · Message Keys Need Attention'
        : 'Device Verified · Loading Message Keys';
  } else if (session?.identityReplaced && (need === 'verify' || need === 'unverified')) {
    label = 'Verify This Device Again';
  }
  // This device's own need comes first; the other devices can be verified
  // only from a verified one.
  if (!need && !dialog && session?.verified) return <UnverifiedOthersTab account={account} />;
  return (
    <>
      {need && label && (
        <SidebarItem
          active={!!dialog}
          className={critical ? css.UnverifiedTab : undefined}
          as="button"
          type="button"
          aria-label={label}
          data-testid="recovery-tab"
          data-need={need}
          data-keys={keys}
          onClick={() => setDialog(need)}
        >
          <SidebarItemTooltip tooltip={label}>
            {(triggerRef) => (
              <SidebarAvatar
                className={critical ? css.UnverifiedAvatar : css.UnverifiedOtherAvatar}
                ref={triggerRef}
                outlined
              >
                <Icon
                  style={{ color: critical ? color.Critical.Main : color.Warning.Main }}
                  src={Icons.ShieldUser}
                />
              </SidebarAvatar>
            )}
          </SidebarItemTooltip>
        </SidebarItem>
      )}
      {dialog === 'verify' && <VerifyWithRecovery onClose={close} />}
      {dialog === 'setup' && <SetUpRecovery onClose={close} />}
      {dialog === 'unverified' && (!session?.verified || settingUp) && (
        <UnverifiedNotice onClose={close} onSetUp={() => setSettingUp(true)} />
      )}
      {dialog === 'damaged' && <DamagedIdentityNotice onClose={close} />}
      {(dialog === 'keys' || (dialog === 'unverified' && session?.verified && !settingUp)) && (
        <MessageKeysDialog onClose={close} openDevices={() => setDialog('devices')} />
      )}
      {dialog === 'devices' && (
        <SettingsModal requestClose={close}>
          <Settings initialPage={SettingsPages.DevicesPage} requestClose={close} />
        </SettingsModal>
      )}
    </>
  );
}
