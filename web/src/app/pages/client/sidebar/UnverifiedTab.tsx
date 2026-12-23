import React, { useEffect, useState } from 'react';
import { useSetAtom } from 'jotai';
import { color, Icon, Icons } from 'folds';
import { SidebarAvatar, SidebarItem, SidebarItemTooltip } from '../../../components/sidebar';
import * as css from './UnverifiedTab.css';
import * as railCss from './AccountRail.css';
import { useAccount, useShownSessionVerification, useStreamValue } from '../../../../backend/hooks';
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
} from '../../../features/recovery/recoveryNeed';
import { signInAsked } from '../../../features/recovery/signInVerificationState';
import { openVerificationAtom, signInRequest } from '../../../state/verificationRequest';
import { useMessageKeys } from '../../../features/recovery/MessageKeysProvider';
import type { AccountSummary } from '../../../../backend/protocol.gen';
import { railNeed } from './railNeed';
import { accountOpening } from '../../../state/backend';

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
 * Another device of the account asks this one to verify it, or asked and was
 * not answered in time: opens that verification.
 */
function SignInMark({ expired, onClick }: { expired: boolean; onClick: () => void }) {
  const label = expired ? 'New Sign-In Not Verified' : 'New Sign-In to Verify';
  return (
    <button
      type="button"
      className={railCss.OtherDevice}
      data-testid="sign-in-request"
      data-asks
      data-expired={expired || undefined}
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <Icon size="50" src={Icons.Monitor} filled />
    </button>
  );
}

/**
 * Once this device needs nothing, points to the other devices of the account
 * that are not verified, with their count, and opens Settings > Devices.
 * Devices whose trust is not known are told only there.
 */
function UnverifiedOthersTab({ account }: { account: string | undefined }) {
  // The rows as last read, with their trust, also while the list is read
  // again (the store keeps them, see `keptTrust`).
  const list = useStreamValue('devices', {}, account);
  const count = list ? unverifiedOtherDevices(list.devices) : 0;
  const label = `Other Devices to Verify: ${count}`;
  const [settings, setSettings] = useState(false);
  const closeSettings = () => setSettings(false);
  const openVerification = useSetAtom(openVerificationAtom);
  const verification = useStreamValue('verification', {}, account);
  const request = signInRequest(verification, account);
  if (request && account && !settings) {
    return (
      <SignInMark expired={request === 'expired'} onClick={() => openVerification({ account })} />
    );
  }
  return (
    <>
      {count > 0 && (
        <button
          type="button"
          className={railCss.OtherDevice}
          data-testid="unverified-devices-tab"
          data-count={count}
          aria-label={label}
          title={label}
          onClick={() => setSettings(true)}
        >
          <Icon size="50" src={Icons.Monitor} filled />
        </button>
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
  // The shield shows this device's verification as last read, also while it
  // is checked again; the dialogs it opens act only on what is proven now.
  const session = useShownSessionVerification(account);
  const current = recoveryNeed(session);
  const verified = deviceVerification(session);
  const { status: keys, acknowledged } = useMessageKeys();

  const settled = useSettled(account, current === 'unverified');
  const need = railNeed(current, keys, settled, acknowledged);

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

  const openNeed = (kind: RecoveryNeed | 'keys') => {
    // The question of a new sign-in, which can still wait to open, is this one.
    if (kind !== 'setup' && kind !== 'keys') signInAsked(account);
    setDialog(kind);
  };

  const critical = need !== 'setup' && need !== 'keys';
  let label = need && need !== 'keys' ? TOOLTIP[need] : undefined;
  if (need === 'keys') {
    label = 'Device Verified · Message Keys Need Attention';
  } else if (session?.identityReplaced && (need === 'verify' || need === 'unverified')) {
    label = 'Verify This Device Again';
  }
  // This device's own need comes first; the other devices can be verified
  // only from a verified one.
  if (!need && !dialog && verified) {
    return <UnverifiedOthersTab account={account} />;
  }
  return (
    <>
      {need && label && !critical && (
        <button
          type="button"
          className={railCss.Shield}
          aria-label={label}
          title={label}
          data-testid="recovery-tab"
          data-variant="shield"
          data-need={need}
          data-keys={keys}
          onClick={() => openNeed(need)}
        >
          <Icon size="50" src={Icons.ShieldUser} filled />
        </button>
      )}
      {need && label && critical && (
        <SidebarItem
          active={!!dialog}
          className={css.UnverifiedTab}
          as="button"
          type="button"
          aria-label={label}
          // A dialog over the page, as Settings.
          aria-current={undefined}
          data-testid="recovery-tab"
          data-variant="tile"
          data-need={need}
          data-keys={keys}
          onClick={() => openNeed(need)}
        >
          <SidebarItemTooltip tooltip={label}>
            {(triggerRef) => (
              <SidebarAvatar className={css.UnverifiedAvatar} ref={triggerRef} outlined>
                <Icon style={{ color: color.Critical.Main }} src={Icons.ShieldUser} />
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
 * The shield of an account that is not the open one, read from its session
 * alone with the open account's rules: what this device needs for it.
 * Its other devices are counted once it is opened (that needs its device
 * list, which is not kept for an account off the screen).
 */
export function AccountShieldMark({
  summary,
  onClick,
}: {
  summary: AccountSummary;
  onClick: () => void;
}) {
  if (accountOpening(summary) === 'sessionEnded') {
    let label = 'Session ended. Log in again';
    if (summary.attention === 'softLogout') label = 'Session expired. Log in again';
    else if (summary.phase === 'failed' || summary.attention === 'startFailed')
      label = 'Could not start. Log in again';
    return (
      <button
        type="button"
        className={railCss.Shield}
        data-damaged
        data-testid="account-session-problem"
        aria-label={label}
        title={label}
        onClick={onClick}
      >
        <Icon size="50" src={Icons.Warning} filled />
      </button>
    );
  }
  return <BackgroundAccountShield account={summary.account} onClick={onClick} />;
}

function BackgroundAccountShield({ account, onClick }: { account: string; onClick: () => void }) {
  const openVerification = useSetAtom(openVerificationAtom);
  const request = signInRequest(useStreamValue('verification', {}, account), account);
  // Shown as last read, also while it is checked again: it only opens the
  // account.
  const session = useShownSessionVerification(account);
  const current = recoveryNeed(session);
  const settled = useSettled(account, current === 'unverified');
  const need = railNeed(current, undefined, settled);
  if (request && deviceVerification(session)) {
    return (
      <SignInMark
        expired={request === 'expired'}
        onClick={() => {
          openVerification({ account });
          onClick();
        }}
      />
    );
  }
  if (!need || need === 'keys') return null;
  const label = TOOLTIP[need];
  return (
    <button
      type="button"
      className={railCss.Shield}
      data-damaged={need === 'damaged'}
      data-testid="account-shield"
      data-need={need}
      title={label}
      aria-label={label}
      onClick={onClick}
    >
      <Icon size="50" src={Icons.ShieldUser} filled />
    </button>
  );
}
