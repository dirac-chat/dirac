import React, { useEffect, useReducer, useState } from 'react';
import { useSetAtom } from 'jotai';
import { color, Icon, Icons } from 'folds';
import { SidebarAvatar, SidebarItem, SidebarItemTooltip } from '../../../components/sidebar';
import * as css from './UnverifiedTab.css';
import { onSignInsChanged } from '../../../state/signIns';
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
  verificationCheckDescription,
} from '../../../features/recovery/recoveryNeed';
import { openVerificationAtom, signInRequest } from '../../../state/verificationRequest';
import { useMessageKeys } from '../../../features/recovery/MessageKeysProvider';
import type { AccountSummary } from '../../../../backend/protocol.gen';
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

// What stays unknown about other devices claims the rail for this long at
// most, while the backend checks again several times; Settings > Devices
// keeps showing it. Nothing the user does can resolve it from the rail.
const GIVE_UP_MS = 120_000;

/**
 * Since when the other devices of each account have been unresolved, and
 * what was unresolved then (their IDs, or `pending` for a list without a
 * ready snapshot to name them): kept across remounts of the rail, so that
 * the period does not start over with them.
 */
const unresolvedSince = new Map<string, { key: string; since: number }>();

/**
 * Whether the other devices named by `unresolved` (empty when nothing is
 * unresolved) have been unresolved long enough to be shown, and not so long
 * that showing them stopped: a change of what is unresolved starts over.
 * Read at render from the time it started, so that a change never shows
 * the phase of what was unresolved before.
 */
function useBoundedAttention(account: string | undefined, unresolved: string) {
  const id = account ?? '';
  let entry = unresolvedSince.get(id);
  if (!unresolved) {
    unresolvedSince.delete(id);
    entry = undefined;
  } else if (entry?.key !== unresolved) {
    entry = { key: unresolved, since: Date.now() };
    unresolvedSince.set(id, entry);
  }
  const since = entry?.since;
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (since === undefined) return undefined;
    const now = Date.now();
    const timers = [since + SETTLE_MS, since + GIVE_UP_MS]
      .filter((at) => at > now)
      .map((at) => window.setTimeout(rerender, at - now));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [since]);
  if (since === undefined) return false;
  const age = Date.now() - since;
  return age >= SETTLE_MS && age < GIVE_UP_MS;
}

// What was unresolved for a sign-in that ended goes, in every view: a later
// sign-in of the same user starts its own period.
onSignInsChanged(({ ended }) =>
  ended.forEach(({ account }) => {
    unresolvedSince.delete(account);
  })
);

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
 * Once this device needs nothing, points to the other devices of the account
 * that are not verified, with their count, and opens Settings > Devices.
 */
const useOtherDevicesState = (account: string | undefined) => {
  // The rows as last read, with their trust, also while the list is read
  // again (the store keeps them, see `keptTrust`): only a sign-in whose list
  // has said nothing yet is pending.
  const list = useStreamValue('devices', {}, account);
  const unknown = list
    ? list.devices.filter(
        (device) =>
          !device.current &&
          (device.verificationError ||
            (device.hasKeys !== false && deviceVerification(device) === undefined))
      )
    : [];
  const count = list ? unverifiedOtherDevices(list.devices) : 0;
  const failed =
    list?.status === 'error' ||
    list?.devices.some((device) => !device.current && device.verificationError);
  const checking =
    !list ||
    unknown.some((device) => device.hasKeys !== false && deviceVerification(device) === undefined);
  const unresolved = list
    ? unknown
        .map((device) => device.deviceId)
        .sort()
        .join(' ')
    : 'pending';
  const shown = useBoundedAttention(account, checking || failed ? unresolved : '');
  const status = (shown && failed && 'error') || (shown && checking && 'checking') || undefined;
  const label =
    (status === 'error' && 'Could not load device keys.') ||
    (status === 'checking' && 'Device Verification · Loading') ||
    'Other Devices to Verify';
  return { count, status, label };
};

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

function UnverifiedOthersTab({ account }: { account: string | undefined }) {
  const { count, status, label } = useOtherDevicesState(account);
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
      {(count > 0 || status) && (
        <button
          type="button"
          className={railCss.OtherDevice}
          data-testid="unverified-devices-tab"
          data-count={count}
          data-status={status}
          data-checking={status === 'checking' || undefined}
          aria-label={count > 0 ? `${label}: ${count}` : label}
          title={count > 0 ? `${label}: ${count}` : label}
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

  const checking = verified === undefined;
  const settled = useSettled(account, checking || current === 'unverified');
  const visibleNeed = current === 'unverified' && !settled ? undefined : current;
  const need =
    (keys && !acknowledged && 'keys') ||
    visibleNeed ||
    (checking && settled ? 'checking' : undefined);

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
    return <UnverifiedOthersTab account={account} />;
  }
  return (
    <>
      {need && label && !critical && (
        <button
          type="button"
          className={railCss.Shield}
          data-checking={need === 'checking' || undefined}
          aria-label={label}
          title={label}
          data-testid="recovery-tab"
          data-variant="shield"
          data-need={need}
          data-keys={keys}
          onClick={() => setDialog(need === 'checking' ? 'devices' : need)}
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
          data-testid="recovery-tab"
          data-variant="tile"
          data-need={need}
          data-keys={keys}
          onClick={() => setDialog(need === 'checking' ? 'devices' : need)}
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
 * alone with the open account's rules: what this device needs for it, or
 * that its verification could not be checked or is still being checked.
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
  const checking = deviceVerification(session) === undefined;
  const settled = useSettled(account, checking || current === 'unverified');
  let need: RecoveryNeed | 'checking' | undefined =
    current === 'unverified' && !settled ? undefined : current;
  let label = need ? TOOLTIP[need as RecoveryNeed] : undefined;
  if (!need && checking && settled) {
    need = 'checking';
    label = verificationCheckDescription(session?.verificationError);
  }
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
  if (!need || !label) return null;
  return (
    <button
      type="button"
      className={railCss.Shield}
      data-damaged={need === 'damaged'}
      data-checking={need === 'checking' || undefined}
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
