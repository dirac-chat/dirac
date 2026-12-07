import React, {
  FormEventHandler,
  MouseEventHandler,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { FocusTrap } from 'focus-trap-react';
import {
  Badge,
  Box,
  Button,
  Chip,
  Dialog,
  Header,
  Icon,
  IconButton,
  Icons,
  Input,
  Menu,
  MenuItem,
  RectCords,
  Scroll,
  Spinner,
  Text,
  color,
  config,
  toRem,
} from 'folds';
import { Page, PageContent, PageHeader } from '../../../components/page';
import { SettingsHeaderClose } from '../../../components/SettingsHeaderClose';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle, SettingsPageContent } from '../styles.css';
import { SettingTile } from '../../../components/setting-tile';
import { DrawerOrModal } from '../../../components/drawer/DrawerOrModal';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { PopOut } from '../../../components/popout';
import { UiaStep, useUia } from '../../../components/uia';
import { BreakWord } from '../../../styles/Text.css';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { stopPropagation } from '../../../utils/keyboard';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { timeDayMonYear, timeHourMinute, today, yesterday } from '../../../utils/time';
import {
  useAccount,
  useCommand,
  useStreamItems,
  useStreamStatus,
  useStreamValue,
} from '../../../../backend/hooks';
import { AccountManagement, Device } from '../../../../backend/protocol.gen';
import { openExternalUrl } from '../../../utils/desktop';
import { recoveryNeed } from '../../recovery/recoveryNeed';
import { messageKeysDescription } from '../../recovery/messageKeys';
import { useMessageKeys } from '../../recovery/MessageKeysProvider';
import {
  ChangeRecoveryKey,
  DAMAGED_IDENTITY_NOTICE,
  FinishReset,
  ResetIdentity,
  ResetProgressNotice,
  SetUpRecovery,
  UnverifiedNotice,
  VerifyWithRecovery,
} from '../../recovery/RecoveryDialogs';
import { LocalBackup } from './LocalBackup';
import { KeyBackupTile } from './KeyBackup';
import { useCanScan } from '../../verification/qr';

function DeviceTilePlaceholder() {
  return (
    <SequenceCard
      className={SequenceCardStyle}
      style={{ height: toRem(66) }}
      variant="SurfaceVariant"
      direction="Column"
      gap="400"
    />
  );
}

function DeviceActiveTime({ ts }: { ts: number }) {
  const [hour24Clock] = useSetting(settingsAtom, 'hour24Clock');
  const [dateFormatString] = useSetting(settingsAtom, 'dateFormatString');

  let day = timeDayMonYear(ts, dateFormatString);
  if (today(ts)) day = 'Today';
  else if (yesterday(ts)) day = 'Yesterday';
  return (
    <Text className={BreakWord} size="T200">
      <Text size="Inherit" as="span" priority="300">
        {'Last activity: '}
      </Text>
      {`${day} ${timeHourMinute(ts, hour24Clock)}`}
    </Text>
  );
}

type DeviceRenameProps = {
  device: Device;
  onDone: () => void;
};
function DeviceRename({ device, onDone }: DeviceRenameProps) {
  const command = useCommand();
  const [renameState, rename] = useAsyncCallback<void, Error, [string]>(
    useCallback(
      async (displayName) => {
        await command('devices.rename', { deviceId: device.deviceId, displayName });
        onDone();
      },
      [command, device.deviceId, onDone]
    )
  );
  const renaming = renameState.status === AsyncStatus.Loading;

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (renaming) return;
    const input = (evt.target as HTMLFormElement).nameInput as HTMLInputElement | undefined;
    const name = input?.value.trim();
    if (!name || name === device.displayName) return;
    rename(name).catch(() => undefined);
  };

  return (
    <Box as="form" onSubmit={handleSubmit} direction="Column" gap="100">
      <Text size="L400">Device Name</Text>
      <Box gap="200">
        <Box grow="Yes" direction="Column">
          <Input
            name="nameInput"
            size="300"
            variant="Secondary"
            radii="300"
            defaultValue={device.displayName}
            autoFocus
            required
            readOnly={renaming}
          />
        </Box>
        <Button
          type="submit"
          size="300"
          variant="Success"
          radii="300"
          disabled={renaming}
          before={renaming && <Spinner size="100" variant="Success" fill="Solid" />}
        >
          <Text size="B300">Save</Text>
        </Button>
        <Button
          type="button"
          size="300"
          variant="Secondary"
          fill="Soft"
          radii="300"
          onClick={onDone}
          disabled={renaming}
        >
          <Text size="B300">Cancel</Text>
        </Button>
      </Box>
      {renameState.status === AsyncStatus.Error ? (
        <Text size="T200" style={{ color: color.Critical.Main }}>
          {renameState.error.message}
        </Text>
      ) : (
        <Text size="T200">Device names are visible to public.</Text>
      )}
    </Box>
  );
}

type DeviceTileProps = {
  device: Device;
  /** Whether the tile is picked for signing out. */
  picked?: boolean;
  onPick?: (deviceId: string) => void;
  /** Whether this device can verify the tile's device: it is verified itself. */
  canVerify?: boolean;
  /**
   * The identity provider's page that removes the device: Sign Out opens it
   * instead of picking the device.
   */
  removeUrl?: string;
  /** Sign Out is shown but cannot be used yet, or now. */
  signOutHeld?: boolean;
};
function DeviceTile({
  device,
  picked,
  onPick,
  canVerify,
  removeUrl,
  signOutHeld,
}: DeviceTileProps) {
  const [details, setDetails] = useState(false);
  const [edit, setEdit] = useState(false);
  const closeEdit = useCallback(() => setEdit(false), []);
  const command = useCommand();
  const canScan = useCanScan();
  // The verification itself shows in its own dialog, from the stream.
  const [verifyState, verify] = useAsyncCallback<void, unknown, []>(
    useCallback(async () => {
      await command('crypto.requestDeviceVerification', { deviceId: device.deviceId, canScan });
    }, [command, device.deviceId, canScan])
  );
  const asking = verifyState.status === AsyncStatus.Loading;

  return (
    <SequenceCard
      className={SequenceCardStyle}
      variant={picked ? 'Critical' : 'SurfaceVariant'}
      direction="Column"
      gap="300"
      data-device-id={device.deviceId}
    >
      <SettingTile
        before={
          <IconButton
            variant={picked ? 'Critical' : 'Secondary'}
            outlined={details}
            radii="300"
            onClick={() => setDetails(!details)}
            aria-label="Details"
            aria-pressed={details}
          >
            <Icon size="50" src={details ? Icons.ChevronBottom : Icons.ChevronRight} />
          </IconButton>
        }
        after={
          !edit && (
            <Box shrink="No" alignItems="Center" gap="200">
              {device.verified && (
                <Badge variant="Success" fill="Soft" radii="Pill" outlined>
                  <Text size="L400">Verified</Text>
                </Badge>
              )}
              {!device.verified && device.hasKeys && (
                <Badge variant="Critical" fill="Soft" radii="Pill" outlined>
                  <Text size="L400">Unverified</Text>
                </Badge>
              )}
              {canVerify && !device.current && !device.verified && device.hasKeys && (
                <Chip
                  variant="Primary"
                  radii="Pill"
                  disabled={asking}
                  before={asking && <Spinner size="50" variant="Primary" fill="Solid" />}
                  onClick={() => verify().catch(() => undefined)}
                  data-testid="verify-device"
                >
                  <Text size="B300">Verify</Text>
                </Chip>
              )}
              {/* A device that takes no part in encryption has nothing to verify. */}
              {!device.hasKeys && (
                <Badge variant="Secondary" fill="Soft" radii="Pill" outlined>
                  <Text size="L400">No Encryption</Text>
                </Badge>
              )}
              <Chip variant="Secondary" radii="Pill" onClick={() => setEdit(true)}>
                <Text size="B300">Rename</Text>
              </Chip>
              {removeUrl && (
                <Chip
                  variant="Secondary"
                  radii="Pill"
                  onClick={() => {
                    openExternalUrl(removeUrl).catch(() => undefined);
                  }}
                  data-testid="remove-at-provider"
                >
                  <Text size="B300">Sign Out</Text>
                </Chip>
              )}
              {!removeUrl && onPick && (
                <Chip
                  variant={picked ? 'Critical' : 'Secondary'}
                  radii="Pill"
                  aria-pressed={picked}
                  disabled={signOutHeld}
                  onClick={signOutHeld ? undefined : () => onPick(device.deviceId)}
                  data-testid="sign-out-device"
                >
                  <Text size="B300">{picked ? 'Keep' : 'Sign Out'}</Text>
                </Chip>
              )}
            </Box>
          )
        }
      >
        <Text size="T300">{device.displayName ?? device.deviceId}</Text>
        <Box direction="Column">
          {typeof device.lastSeenTs === 'number' && <DeviceActiveTime ts={device.lastSeenTs} />}
          {details && (
            <>
              <Text className={BreakWord} size="T200" priority="300">
                Device ID: <i>{device.deviceId}</i>
              </Text>
              {device.lastSeenIp && (
                <Text className={BreakWord} size="T200" priority="300">
                  IP Address: <i>{device.lastSeenIp}</i>
                </Text>
              )}
            </>
          )}
        </Box>
      </SettingTile>
      {edit && <DeviceRename device={device} onDone={closeEdit} />}
      {verifyState.status === AsyncStatus.Error && (
        <Text size="T200" style={{ color: color.Critical.Main }}>
          {(verifyState.error instanceof Error && verifyState.error.message) || 'Unexpected Error!'}
        </Text>
      )}
    </SequenceCard>
  );
}

type SignOutBarProps = {
  deviceIds: string[];
  onDone: () => void;
  onCancel: () => void;
};
/** Signs the picked devices out, asking what the homeserver asks first. */
function SignOutBar({ deviceIds, onDone, onCancel }: SignOutBarProps) {
  const command = useCommand();
  const { question, run } = useUia();
  const [signOutState, signOut] = useAsyncCallback<void, unknown, []>(
    useCallback(async () => {
      const done = await run((onAsk) =>
        command('devices.delete', { deviceIds }, { onAsk }).then(() => true)
      );
      if (done) onDone();
    }, [command, run, deviceIds, onDone])
  );
  const busy = signOutState.status === AsyncStatus.Loading;
  let failure: string | undefined;
  if (signOutState.status === AsyncStatus.Error) {
    const { error } = signOutState;
    failure = (error instanceof Error && error.message) || 'Unexpected Error!';
  }
  const giveUp = () => {
    if (question && !question.busy) question.answer(null);
  };

  return (
    <>
      <SequenceCard
        className={SequenceCardStyle}
        variant="Critical"
        direction="Column"
        gap="200"
        data-testid="sign-out-bar"
      >
        <Box alignItems="Center" gap="300">
          <Box grow="Yes" direction="Column">
            <Text size="T300">
              {deviceIds.length === 1
                ? 'Sign 1 device out?'
                : `Sign ${deviceIds.length} devices out?`}
            </Text>
            {failure && (
              <Text size="T200" style={{ color: color.Critical.Main }}>
                {failure}
              </Text>
            )}
          </Box>
          <Button
            size="300"
            variant="Secondary"
            fill="Soft"
            radii="300"
            onClick={onCancel}
            disabled={busy}
          >
            <Text size="B300">Cancel</Text>
          </Button>
          <Button
            size="300"
            variant="Critical"
            radii="300"
            onClick={() => signOut().catch(() => undefined)}
            disabled={busy}
            before={busy && !question && <Spinner size="100" variant="Critical" fill="Solid" />}
          >
            <Text size="B300">Sign Out</Text>
          </Button>
        </Box>
      </SequenceCard>
      <DrawerOrModal
        open={!!question}
        desktopContent
        scope="devices-password"
        requestClose={giveUp}
        focusTrapOptions={{
          onDeactivate: giveUp,
          clickOutsideDeactivates: true,
          escapeDeactivates: stopPropagation,
        }}
      >
        <Dialog variant="Surface" data-testid="devices-password">
          <Header
            style={{ padding: `0 ${config.space.S200} 0 ${config.space.S400}` }}
            variant="Surface"
            size="500"
          >
            <Box grow="Yes">
              <Text size="H4">Confirm It Is You</Text>
            </Box>
          </Header>
          <Box style={{ padding: config.space.S400, paddingTop: 0 }} direction="Column">
            {question && (
              <UiaStep question={question} action="signs devices out" submit="Sign Out" />
            )}
          </Box>
        </Dialog>
      </DrawerOrModal>
    </>
  );
}

type RecoveryDialog =
  | 'verify'
  | 'recoverKeys'
  | 'setup'
  | 'unverified'
  | 'reset'
  | 'damagedReset'
  | 'changeKey'
  | 'finishReset';

type VerificationOptionsProps = {
  /** Recovery is set up and this device holds what it keeps. */
  recoveryOpen: boolean;
  onPick: (dialog: RecoveryDialog) => void;
};
/** The rarely wanted things to do about the account's identity. */
function VerificationOptions({ recoveryOpen, onPick }: VerificationOptionsProps) {
  const [menuCords, setMenuCords] = useState<RectCords>();

  const handleMenu: MouseEventHandler<HTMLButtonElement> = (event) => {
    setMenuCords(event.currentTarget.getBoundingClientRect());
  };

  const pick = (dialog: RecoveryDialog) => () => {
    setMenuCords(undefined);
    // Let the menu's focus trap go before the dialog sets up its own.
    setTimeout(() => onPick(dialog), 100);
  };

  return (
    <>
      <IconButton
        aria-pressed={!!menuCords}
        aria-label="Verification Options"
        variant="SurfaceVariant"
        size="300"
        radii="300"
        onClick={handleMenu}
      >
        <Icon size="100" src={Icons.VerticalDots} />
      </IconButton>
      <PopOut
        anchor={menuCords}
        offset={5}
        position="Bottom"
        align="Center"
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              onDeactivate: () => setMenuCords(undefined),
              clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
              allowOutsideClick: drawerAwareAllowOutsideClick,
              isKeyForward: (evt: KeyboardEvent) =>
                evt.key === 'ArrowDown' || evt.key === 'ArrowRight',
              isKeyBackward: (evt: KeyboardEvent) =>
                evt.key === 'ArrowUp' || evt.key === 'ArrowLeft',
              escapeDeactivates: stopPropagation,
            }}
          >
            <Menu>
              <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
                {recoveryOpen && (
                  <MenuItem onClick={pick('changeKey')} size="300" radii="300" fill="None">
                    <Text as="span" size="T300" truncate>
                      Change Recovery Key
                    </Text>
                  </MenuItem>
                )}
                <MenuItem
                  variant="Critical"
                  onClick={pick('reset')}
                  size="300"
                  radii="300"
                  fill="None"
                >
                  <Text as="span" size="T300" truncate>
                    Reset
                  </Text>
                </MenuItem>
              </Box>
            </Menu>
          </FocusTrap>
        }
      />
    </>
  );
}

/** Accounts whose homeserver named an identity provider in this page. */
const providerAccounts = new Set<string>();

/**
 * How the other devices are signed out: not known yet (`pending`), here
 * (`local`), at the identity provider the homeserver names (`provider`), or
 * not now (`unreachable`: the homeserver could not be asked, and it named a
 * provider before; signing out here could take the wrong way).
 */
type SignOutWay = 'pending' | 'local' | 'provider' | 'unreachable';

/**
 * The identity provider's pages for the account's devices, when the
 * homeserver names one: asked again whenever the other devices change, and
 * only an answer for the current account and devices counts, so that each
 * device has its removal page before anything signs it out.
 */
function useAccountManagement(
  account: string | undefined,
  deviceIds: string[]
): { way: SignOutWay; management?: AccountManagement; retry: () => void } {
  const command = useCommand();
  const key = JSON.stringify([account, deviceIds]);
  const [attempt, setAttempt] = useState(0);
  const [answer, setAnswer] = useState<{ key: string; management: AccountManagement }>();
  useEffect(() => {
    let current = true;
    const [, ids] = JSON.parse(key) as [string | undefined, string[]];
    command('devices.accountManagement', { deviceIds: ids }).then(
      (management) => {
        if (current) setAnswer({ key, management });
      },
      () => {
        if (current) setAnswer({ key, management: { remove: {}, unreachable: true } });
      }
    );
    return () => {
      current = false;
    };
  }, [command, key, attempt]);
  const retry = useCallback(() => {
    setAnswer(undefined);
    setAttempt((count) => count + 1);
  }, []);
  if (answer?.key !== key) return { way: 'pending', retry };
  const { management } = answer;
  if (management.devices) {
    if (account) providerAccounts.add(account);
    return { way: 'provider', management, retry };
  }
  if (management.unreachable && account && providerAccounts.has(account)) {
    return { way: 'unreachable', retry };
  }
  return { way: 'local', retry };
}

type DevicesProps = {
  requestClose: () => void;
};
/**
 * The devices the account is logged in on: this one, the others, whether
 * the account vouches for each, and signing the others out.
 */
export function Devices({ requestClose }: DevicesProps) {
  const account = useAccount();
  const session = useStreamValue('session', {}, account);
  const { status: messageKeys, error: recoveryError } = useMessageKeys();
  const devices = useStreamItems('devices', {}, account);
  const status = useStreamStatus('devices', {}, account);
  const [picked, setPicked] = useState<string[]>([]);
  const [dialog, setDialog] = useState<RecoveryDialog>();

  const current = useMemo(() => devices.find((device) => device.current), [devices]);
  const others = useMemo(
    () =>
      devices
        .filter((device) => !device.current)
        .sort((a, b) => (b.lastSeenTs ?? 0) - (a.lastSeenTs ?? 0)),
    [devices]
  );
  const {
    way,
    management,
    retry: retryManagement,
  } = useAccountManagement(
    account,
    useMemo(() => others.map((device) => device.deviceId), [others])
  );
  const dashboard = management?.devices;
  // With the identity provider's pages, devices are removed there.
  const removeUrls = way === 'provider' ? management?.remove : undefined;
  // A device that was signed out elsewhere drops out of what is picked, and
  // nothing is picked unless devices are signed out here.
  const pickedIds =
    way === 'local' ? picked.filter((id) => others.some((device) => device.deviceId === id)) : [];

  const togglePick = useCallback((deviceId: string) => {
    setPicked((ids) =>
      ids.includes(deviceId) ? ids.filter((id) => id !== deviceId) : [...ids, deviceId]
    );
  }, []);
  const clearPicked = useCallback(() => setPicked([]), []);

  const need = recoveryNeed(session);
  const verified = session?.verified === true;
  const keysNeedHelp = messageKeys === 'stalled' || messageKeys === 'failed';

  return (
    <Page>
      <PageHeader outlined={false}>
        <Box grow="Yes" gap="200">
          <Box grow="Yes" alignItems="Center" gap="200">
            <Text size="H3" truncate>
              Devices
            </Text>
          </Box>
          <Box shrink="No">
            <SettingsHeaderClose onClick={requestClose} />
          </Box>
        </Box>
      </PageHeader>
      <Box grow="Yes">
        <Scroll hideTrack visibility="Hover">
          <PageContent className={SettingsPageContent}>
            <Box direction="Column" gap="700">
              <Box
                direction="Column"
                gap="100"
                data-testid="device-security"
                data-recovery={session?.recovery}
                data-keys={messageKeys}
              >
                <Text size="L400">Security</Text>
                <SequenceCard
                  className={SequenceCardStyle}
                  variant="SurfaceVariant"
                  direction="Column"
                  gap="400"
                >
                  <SettingTile
                    title="Device Verification"
                    description={
                      (verified && messageKeysDescription(messageKeys, recoveryError)) ||
                      (need === 'damaged' && (
                        <span data-testid="identity-damaged">{DAMAGED_IDENTITY_NOTICE}</span>
                      )) ||
                      (session?.identityReplaced &&
                        'Your identity was reset on another device. Verify this device again.') ||
                      'Verify this device to read your encrypted messages on it.'
                    }
                    after={
                      <Box gap="200" alignItems="Center">
                        <Badge
                          variant={verified ? 'Success' : 'Critical'}
                          fill="Soft"
                          radii="Pill"
                          outlined
                        >
                          <Text size="L400">{verified ? 'Verified' : 'Unverified'}</Text>
                        </Badge>
                        {need && (
                          <Button
                            size="300"
                            radii="300"
                            variant={need === 'setup' ? 'Secondary' : 'Critical'}
                            fill="Soft"
                            onClick={() => setDialog(need === 'damaged' ? 'damagedReset' : need)}
                          >
                            <Text size="B300">
                              {(need === 'setup' && 'Set Up Recovery') ||
                                (need === 'damaged' && 'Reset') ||
                                'Verify'}
                            </Text>
                          </Button>
                        )}
                        {keysNeedHelp && session?.recovery === 'incomplete' && (
                          <Button
                            size="300"
                            radii="300"
                            variant="Secondary"
                            fill="Soft"
                            onClick={() => setDialog('recoverKeys')}
                          >
                            <Text size="B300">Enter Recovery Key</Text>
                          </Button>
                        )}
                        <VerificationOptions
                          recoveryOpen={session?.recovery === 'enabled'}
                          onPick={setDialog}
                        />
                      </Box>
                    }
                  />
                  {session?.resetProgress && (
                    <ResetProgressNotice
                      progress={session.resetProgress}
                      resetId={session.resetId}
                      onFinish={() => setDialog('finishReset')}
                      onReset={() => setDialog('reset')}
                    />
                  )}
                </SequenceCard>
              </Box>
              <Box direction="Column" gap="100" data-testid="current-device">
                <Text size="L400">Current</Text>
                {current ? (
                  <DeviceTile
                    device={{ ...current, verified: session ? verified : current.verified }}
                  />
                ) : (
                  <DeviceTilePlaceholder />
                )}
                <SequenceCard
                  className={SequenceCardStyle}
                  variant="SurfaceVariant"
                  direction="Column"
                  gap="400"
                >
                  <KeyBackupTile />
                </SequenceCard>
              </Box>
              {status !== 'ready' && devices.length === 0 && (
                <Box direction="Column" gap="100">
                  <DeviceTilePlaceholder />
                  <DeviceTilePlaceholder />
                </Box>
              )}
              {others.length > 0 && (
                <Box direction="Column" gap="100" data-testid="other-devices">
                  <Text size="L400">Others</Text>
                  {dashboard && (
                    <SequenceCard
                      className={SequenceCardStyle}
                      variant="SurfaceVariant"
                      direction="Column"
                      gap="400"
                      data-testid="device-dashboard"
                    >
                      <SettingTile
                        title="Device Dashboard"
                        description="Manage your devices on OIDC dashboard."
                        after={
                          <Button
                            size="300"
                            variant="Secondary"
                            fill="Soft"
                            radii="300"
                            outlined
                            onClick={() => {
                              openExternalUrl(dashboard).catch(() => undefined);
                            }}
                          >
                            <Text size="B300">Open</Text>
                          </Button>
                        }
                      />
                    </SequenceCard>
                  )}
                  {others.map((device) => (
                    <DeviceTile
                      key={device.deviceId}
                      device={device}
                      picked={pickedIds.includes(device.deviceId)}
                      onPick={togglePick}
                      canVerify={verified}
                      removeUrl={removeUrls?.[device.deviceId]}
                      signOutHeld={way === 'pending' || way === 'unreachable'}
                    />
                  ))}
                  {way === 'unreachable' && (
                    <Box
                      direction="Column"
                      gap="200"
                      alignItems="Start"
                      data-testid="provider-unreachable"
                    >
                      <Text size="T200" style={{ color: color.Warning.Main }}>
                        <b>Could not reach your homeserver to find where devices are signed out.</b>
                      </Text>
                      <Button
                        size="300"
                        variant="Secondary"
                        fill="Soft"
                        radii="300"
                        onClick={retryManagement}
                      >
                        <Text size="B300">Try Again</Text>
                      </Button>
                    </Box>
                  )}
                  {pickedIds.length > 0 && (
                    <SignOutBar deviceIds={pickedIds} onDone={clearPicked} onCancel={clearPicked} />
                  )}
                </Box>
              )}
              <LocalBackup />
            </Box>
          </PageContent>
        </Scroll>
      </Box>
      {dialog === 'verify' && <VerifyWithRecovery onClose={() => setDialog(undefined)} />}
      {dialog === 'recoverKeys' && (
        <VerifyWithRecovery onClose={() => setDialog(undefined)} recoverKeys />
      )}
      {dialog === 'setup' && <SetUpRecovery onClose={() => setDialog(undefined)} />}
      {dialog === 'unverified' && !verified && (
        <UnverifiedNotice onClose={() => setDialog(undefined)} />
      )}
      {dialog === 'reset' && <ResetIdentity onClose={() => setDialog(undefined)} />}
      {dialog === 'damagedReset' && (
        <ResetIdentity onClose={() => setDialog(undefined)} onlyIfDamaged />
      )}
      {dialog === 'changeKey' && <ChangeRecoveryKey onClose={() => setDialog(undefined)} />}
      {dialog === 'finishReset' && <FinishReset onClose={() => setDialog(undefined)} />}
    </Page>
  );
}
