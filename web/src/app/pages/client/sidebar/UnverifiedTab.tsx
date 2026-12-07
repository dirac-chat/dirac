import React, { useEffect, useState } from 'react';
import { Badge, color, Icon, Icons, Text } from 'folds';
import {
  SidebarAvatar,
  SidebarItem,
  SidebarItemBadge,
  SidebarItemTooltip,
} from '../../../components/sidebar';
import * as css from './UnverifiedTab.css';
import * as railCss from './AccountRail.css';
import {
  useAccount,
  useSessionVerification,
  useStreamStatus,
  useStreamValue,
} from '../../../../backend/hooks';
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
  deviceVerification,
  recoveryNeed,
  unverifiedOtherDevices,
  verificationCheckDescription,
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

function useSettled(account: string | undefined, waiting: boolean) {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    setSettled(false);
    if (!waiting) return undefined;
    const timer = window.setTimeout(() => setSettled(true), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [account, waiting]);
  return settled;
}

/**
 * `tile`: a tile of its own on the rail. `shield`: a small shield on the
 * corner of the account's avatar, amber, red only for a damaged identity,
 * dimmed while the verification is still being checked. Both open the same
 * dialogs.
 */
export type UnverifiedTabVariant = 'tile' | 'shield';

/**
 * Once this device needs nothing, points to the other devices of the account
 * that are not verified, with their count, and opens Settings > Devices.
 */
const useOtherDevicesState = (account: string | undefined) => {
  const list = useStreamValue('devices', {}, account);
  const streamReady = useStreamStatus('devices', {}, account) === 'ready';
  const ready = streamReady && list?.status === 'ready';
  const count = ready ? unverifiedOtherDevices(list.devices) : 0;
  const failed =
    streamReady &&
    (list?.status === 'error' ||
      list?.devices.some((device) => !device.current && device.verificationError));
  const checking =
    !ready ||
    list.devices.some(
      (device) =>
        !device.current && device.hasKeys !== false && deviceVerification(device) === undefined
    );
  const settled = useSettled(account, checking || Boolean(failed));
  const status = (settled && failed && 'error') || (settled && checking && 'checking') || undefined;
  const label =
    (status === 'error' && 'Could not load device keys.') ||
    (status === 'checking' && 'Device Verification · Loading') ||
    'Unverified Devices';
  return { count, status, label };
};

function UnverifiedOthersTab({
  account,
  variant,
}: {
  account: string | undefined;
  variant: UnverifiedTabVariant;
}) {
  const { count, status, label } = useOtherDevicesState(account);
  const [settings, setSettings] = useState(false);
  const closeSettings = () => setSettings(false);
  return (
    <>
      {(count > 0 || status) && variant === 'shield' && (
        <button
          type="button"
          className={railCss.Shield}
          data-testid="unverified-devices-tab"
          data-count={count}
          data-status={status}
          data-checking={status === 'checking' || undefined}
          aria-label={count > 0 ? `${label}: ${count}` : label}
          title={count > 0 ? `${label}: ${count}` : label}
          onClick={() => setSettings(true)}
        >
          <Icon size="50" src={Icons.ShieldUser} filled />
        </button>
      )}
      {(count > 0 || status) && variant === 'tile' && (
        <SidebarItem
          active={settings}
          as="button"
          type="button"
          data-testid="unverified-devices-tab"
          data-count={count}
          data-status={status}
          aria-label={label}
          onClick={() => setSettings(true)}
        >
          <SidebarItemTooltip tooltip={label}>
            {(triggerRef) => (
              <SidebarAvatar className={css.UnverifiedOtherAvatar} ref={triggerRef} outlined>
                <Icon style={{ color: color.Warning.Main }} src={Icons.ShieldUser} />
              </SidebarAvatar>
            )}
          </SidebarItemTooltip>
          {count > 0 && (
            <SidebarItemBadge hasCount>
              <Badge variant="Warning" size="400" fill="Solid" radii="Pill" outlined={false}>
                <Text as="span" size="L400">
                  {count}
                </Text>
              </Badge>
            </SidebarItemBadge>
          )}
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
export function UnverifiedTab({ variant = 'tile' }: { variant?: UnverifiedTabVariant }) {
  const account = useAccount();
  const session = useSessionVerification(account);
  const current = recoveryNeed(session);
  const verified = deviceVerification(session);
  const { status: keys } = useMessageKeys();

  const checking = verified === undefined;
  const settled = useSettled(account, checking || current === 'unverified');
  const visibleNeed = current === 'unverified' && !settled ? undefined : current;
  const need = (keys && 'keys') || visibleNeed || (checking && settled ? 'checking' : undefined);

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

  const critical =
    need !== 'setup' && need !== 'keys' && (need !== 'checking' || session?.verificationError);
  let label = need && need !== 'keys' && need !== 'checking' ? TOOLTIP[need] : undefined;
  if (need === 'keys') {
    label =
      keys === 'stalled' || keys === 'failed'
        ? 'Device Verified · Message Keys Need Attention'
        : 'Device Verified · Loading Message Keys';
  } else if (need === 'checking') {
    label = verificationCheckDescription(session?.verificationError);
  } else if (session?.identityReplaced && (need === 'verify' || need === 'unverified')) {
    label = 'Verify This Device Again';
  }
  // This device's own need comes first; the other devices can be verified
  // only from a verified one.
  if (!need && !dialog && verified) {
    return <UnverifiedOthersTab account={account} variant={variant} />;
  }
  return (
    <>
      {need && label && variant === 'shield' && (
        <button
          type="button"
          className={railCss.Shield}
          data-damaged={need === 'damaged'}
          data-checking={need === 'checking' || undefined}
          aria-label={label}
          title={label}
          data-testid="recovery-tab"
          data-need={need}
          data-keys={keys}
          onClick={() => setDialog(need === 'checking' ? 'devices' : need)}
        >
          <Icon size="50" src={Icons.ShieldUser} filled />
        </button>
      )}
      {need && label && variant === 'tile' && (
        <SidebarItem
          active={!!dialog}
          className={critical ? css.UnverifiedTab : undefined}
          as="button"
          type="button"
          aria-label={label}
          data-testid="recovery-tab"
          data-need={need}
          data-keys={keys}
          onClick={() => setDialog(need === 'checking' ? 'devices' : need)}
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
      {dialog === 'unverified' && (!verified || settingUp) && (
        <UnverifiedNotice onClose={close} onSetUp={() => setSettingUp(true)} />
      )}
      {dialog === 'damaged' && <DamagedIdentityNotice onClose={close} />}
      {(dialog === 'keys' || (dialog === 'unverified' && verified && !settingUp)) && (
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

/**
 * The shield of an account that is not the open one, read from its own
 * streams with the open account's rules: what it needs, that its
 * verification could not be checked or is still being checked, or its other
 * devices that are not verified. Opening the account offers to act on it.
 */
export function AccountShieldMark({ account }: { account: string }) {
  const session = useSessionVerification(account);
  const current = recoveryNeed(session);
  const verified = deviceVerification(session);
  const checking = verified === undefined;
  const settled = useSettled(account, checking || current === 'unverified');
  const others = useOtherDevicesState(verified ? account : undefined);
  let need: RecoveryNeed | 'checking' | 'devices' | undefined =
    current === 'unverified' && !settled ? undefined : current;
  let label = need ? TOOLTIP[need as RecoveryNeed] : undefined;
  if (!need && checking && settled) {
    need = 'checking';
    label = verificationCheckDescription(session?.verificationError);
  } else if (!need && verified && (others.count > 0 || others.status)) {
    need = 'devices';
    label = others.count > 0 ? `${others.label}: ${others.count}` : others.label;
  }
  if (!need || !label) return null;
  const dim = need === 'checking' || (need === 'devices' && others.status === 'checking');
  return (
    <span
      className={railCss.Shield}
      data-damaged={need === 'damaged'}
      data-checking={dim || undefined}
      data-testid="account-shield"
      data-need={need}
      title={label}
      aria-hidden
    >
      <Icon size="50" src={Icons.ShieldUser} filled />
    </span>
  );
}
