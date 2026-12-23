import React, {
  FormEventHandler,
  MouseEventHandler,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useId,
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
import { UiaQuestion, UiaStep, useUia } from '../../../components/uia';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { BreakWord } from '../../../styles/Text.css';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useKeptRead } from '../../../hooks/useKeptRead';
import { stopPropagation } from '../../../utils/keyboard';
import { useSetting, useTimeZone } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { timeDayMonYear, timeHourMinute, today, yesterday } from '../../../utils/time';
import {
  useAccount,
  useCommand,
  useSessionVerification,
  useShownSessionVerification,
  useSignIn,
  useStreamStatus,
  useStreamValue,
} from '../../../../backend/hooks';
import { Device, UiaAnswer } from '../../../../backend/protocol.gen';
import { BackendError } from '../../../../backend/client';
import { openExternalUrl, openExternalUrlOnceKnown } from '../../../utils/desktop';
import {
  deviceVerification,
  recoveryNeed,
  verificationCheckDescription,
} from '../../recovery/recoveryNeed';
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
import { LinkNewDeviceTile } from './LinkNewDeviceTile';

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
  const zone = useTimeZone();

  let day = timeDayMonYear(ts, dateFormatString, zone);
  if (today(ts, zone)) day = 'Today';
  else if (yesterday(ts, zone)) day = 'Yesterday';
  return (
    <Text className={BreakWord} size="T200">
      <Text size="Inherit" as="span" priority="300">
        {'Last activity: '}
      </Text>
      {`${day} ${timeHourMinute(ts, hour24Clock, zone)}`}
    </Text>
  );
}

/**
 * Beside trust that is shown as last read while it is checked again: what
 * acts on it waits for the answer.
 */
function RecheckingMark() {
  return (
    <Box
      as="span"
      alignItems="Center"
      role="status"
      aria-label="Checking again"
      title="Checking again"
      data-testid="trust-rechecking"
    >
      <Spinner size="50" variant="Secondary" />
    </Box>
  );
}

type DeviceRenameProps = {
  device: Device;
  held: boolean;
  onDone: () => void;
  onActionError: (error: unknown) => void;
};
function DeviceRename({ device, held, onDone, onActionError }: DeviceRenameProps) {
  const id = useId();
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
    if (renaming || held) return;
    const input = (evt.target as HTMLFormElement).nameInput as HTMLInputElement | undefined;
    const name = input?.value.trim();
    if (!name || name === device.displayName) return;
    rename(name).catch(onActionError);
  };

  return (
    <Box as="form" onSubmit={handleSubmit} direction="Column" gap="100">
      <Text id={`${id}name`} size="L400">
        Device Name
      </Text>
      <Box gap="200">
        <Box grow="Yes" direction="Column">
          <Input
            aria-labelledby={`${id}name`}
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
          disabled={renaming || held}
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
   * Verify is shown but held: the trust it rests on is being checked again,
   * and it waits for the answer.
   */
  verifyHeld?: boolean;
  /** The trust shown is the last one read, and is being checked again. */
  rechecking?: boolean;
  /**
   * The identity provider's page that removes the device: Sign Out opens it
   * instead of picking the device.
   */
  removeUrl?: string;
  /** Opens the removal page, asked for again at the click. */
  onRemoveAtProvider?: (deviceId: string) => Promise<void>;
  /** Sign Out is shown but cannot be used yet, or now. */
  signOutHeld?: boolean;
  actionsHeld: boolean;
  onActionError: (error: unknown) => void;
};
function DeviceTile({
  device,
  picked,
  onPick,
  canVerify,
  verifyHeld = false,
  rechecking = false,
  removeUrl,
  onRemoveAtProvider,
  signOutHeld,
  actionsHeld,
  onActionError,
}: DeviceTileProps) {
  const [details, setDetails] = useState(false);
  const [edit, setEdit] = useState(false);
  const [removing, setRemoving] = useState(false);
  const closeEdit = useCallback(() => setEdit(false), []);
  const command = useCommand();
  const canScan = useCanScan();
  // The verification itself shows in its own dialog, from the stream.
  const [verifyState, verify] = useAsyncCallback<void, unknown, []>(
    useCallback(async () => {
      await command('crypto.requestDeviceVerification', { deviceId: device.deviceId, canScan });
    }, [command, device.deviceId, canScan])
  );
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const asking = verifyState.status === AsyncStatus.Loading;
  const verified = deviceVerification(device);
  const unverified = verified === false && (device.current || device.hasKeys === true);

  return (
    <SequenceCard
      className={SequenceCardStyle}
      variant={picked ? 'Critical' : 'SurfaceVariant'}
      direction="Column"
      gap="300"
      data-device-id={device.deviceId}
    >
      <SettingTile
        stackActions={phone}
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
            <Box
              shrink={phone ? 'Yes' : 'No'}
              alignItems="Center"
              gap="200"
              style={phone ? { flexWrap: 'wrap' } : undefined}
            >
              {rechecking && (verified || unverified) && <RecheckingMark />}
              {verified && (
                <Badge variant="Success" fill="Soft" radii="Pill" outlined>
                  <Text size="L400">Verified</Text>
                </Badge>
              )}
              {unverified && (
                <Badge variant="Critical" fill="Soft" radii="Pill" outlined>
                  <Text size="L400">Unverified</Text>
                </Badge>
              )}
              {canVerify && !device.current && unverified && !device.verificationError && (
                <Chip
                  variant="Primary"
                  radii="Pill"
                  disabled={asking || verifyHeld}
                  before={asking && <Spinner size="50" variant="Primary" fill="Solid" />}
                  onClick={verifyHeld ? undefined : () => verify().catch(onActionError)}
                  data-testid="verify-device"
                >
                  <Text size="B300">Verify</Text>
                </Chip>
              )}
              {/* A device that takes no part in encryption has nothing to verify. */}
              {device.hasKeys === false && !device.current && !device.verificationError && (
                <Badge variant="Secondary" fill="Soft" radii="Pill" outlined>
                  <Text size="L400">No Encryption</Text>
                </Badge>
              )}
              <Chip
                variant="Secondary"
                radii="Pill"
                disabled={actionsHeld}
                onClick={() => setEdit(true)}
              >
                <Text size="B300">Rename</Text>
              </Chip>
              {removeUrl && (
                <Chip
                  variant="Secondary"
                  radii="Pill"
                  disabled={signOutHeld || removing}
                  onClick={() => {
                    setRemoving(true);
                    (onRemoveAtProvider?.(device.deviceId) ?? Promise.resolve())
                      .catch(onActionError)
                      .finally(() => setRemoving(false));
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
        <Text className={phone ? BreakWord : undefined} size="T300" data-testid="device-name">
          {device.displayName ?? device.deviceId}
        </Text>
        <Box direction="Column">
          {typeof device.lastSeenTs === 'number' && <DeviceActiveTime ts={device.lastSeenTs} />}
          {device.keysChanged && !device.current && (
            <Text size="T200" priority="300" data-testid="device-keys-changed">
              This device’s keys changed since Dirac last saw it. Verify it again, or sign it out if
              you do not recognize it.
            </Text>
          )}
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
      {edit && (
        <DeviceRename
          device={device}
          held={actionsHeld}
          onDone={closeEdit}
          onActionError={onActionError}
        />
      )}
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
  held: boolean;
  onDone: () => void;
  onCancel: () => void;
  onActionError: (error: unknown) => void;
};
/**
 * Signs the picked devices out, asking what the homeserver asks first. It
 * stays mounted while the list is checked again: a password being typed is
 * kept, and an answer given while `held` waits for the hold to end (the
 * homeserver's list read again, and the removal pages for these devices)
 * before it is sent. The backend checks the list once more as it sends.
 */
function SignOutBar({ deviceIds, held, onDone, onCancel, onActionError }: SignOutBarProps) {
  const command = useCommand();
  const { question: asked, run } = useUia();
  const [waiting, setWaiting] = useState<{ question: UiaQuestion; answer: UiaAnswer }>();
  const pending = waiting?.question === asked ? waiting : undefined;
  useEffect(() => {
    if (held || !pending) return;
    setWaiting(undefined);
    pending.question.answer(pending.answer);
  }, [held, pending]);
  const question: UiaQuestion | undefined = asked && {
    ...asked,
    busy: asked.busy || !!pending,
    answer: (answer) => {
      if (answer !== null && held) setWaiting({ question: asked, answer });
      else asked.answer(answer);
    },
  };
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const [signOutState, signOut] = useAsyncCallback<void, unknown, []>(
    useCallback(async () => {
      const done = await run((onAsk) =>
        command('devices.delete', { deviceIds }, { onAsk }).then(() => true)
      );
      if (done && active.current) onDone();
    }, [command, run, deviceIds, onDone])
  );
  const busy = signOutState.status === AsyncStatus.Loading;
  let failure: string | undefined;
  if (signOutState.status === AsyncStatus.Error) {
    const { error } = signOutState;
    failure = (error instanceof Error && error.message) || 'Unexpected Error!';
  }
  const giveUp = () => {
    if (!asked || asked.busy) return;
    setWaiting(undefined);
    asked.answer(null);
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
            onClick={() => signOut().catch(onActionError)}
            disabled={busy || held}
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
            {pending && (
              <Text size="T200" priority="300" data-testid="sign-out-waiting">
                Checking your devices before signing out…
              </Text>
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

/** A homeserver that could not be reached for the provider's pages. */
class ManagementUnreachable extends Error {}

/**
 * The last known provider pages stay visible while the device IDs change,
 * and when a lookup fails (`useKeptRead`). Signing out waits for the lookup
 * for the current set of IDs.
 */
function useAccountManagement(deviceIds: string[], listReady: boolean) {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  const ids = useMemo(() => deviceIds.slice().sort(), [deviceIds]);
  const idsKey = JSON.stringify(ids);
  // Each new set of IDs is a new lookup; the sign-out bar starts over with it.
  const [request, setRequest] = useState({ key: idsKey, generation: 0 });
  if (request.key !== idsKey) {
    setRequest({ key: idsKey, generation: request.generation + 1 });
  }
  const { generation } = request;
  const read = useCallback(async () => {
    const management = await command('devices.accountManagement', { deviceIds: ids });
    if (management.unreachable) throw new ManagementUnreachable();
    return management;
  }, [command, ids]);
  // The page opened again shows no provider page or link until the
  // homeserver answers it: each opening is a view of its own.
  const [opening] = useState(() => Math.random().toString(36).slice(2));
  const { data, current, refreshing, error, refetch } = useKeptRead({
    view: [account, signIn ?? null, 'devices.accountManagement', opening],
    revision: ids,
    read,
    enabled: listReady,
  });
  const retry = useCallback(() => {
    refetch().catch(() => undefined);
  }, [refetch]);
  const failed = !!error;
  return {
    generation,
    management: data,
    signOutHeld: !listReady || !current || refreshing || failed,
    failed,
    retry,
  };
}

type DevicesProps = {
  requestClose: () => void;
};

const EMPTY_DEVICES: Device[] = [];

function DevicesForSignIn({ requestClose }: DevicesProps) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const account = useAccount();
  const command = useCommand();
  // Trust is shown as last read, with a mark while it is checked again
  // (`shown`); every action that rests on it reads what is proven now
  // (`session`, `listReady`) and is held until then.
  const shown = useShownSessionVerification(account);
  const session = useSessionVerification(account);
  const rechecking = shown?.rechecking ?? false;
  const { status, error: recoveryError, partial } = useMessageKeys();
  const list = useStreamValue('devices', {}, account);
  const listStreamReady = useStreamStatus('devices', {}, account) === 'ready';
  const devices = list?.devices ?? EMPTY_DEVICES;
  const listReady = listStreamReady && list?.status === 'ready';
  const listFailed = listStreamReady && list?.status === 'error';
  const [picked, setPicked] = useState<string[]>([]);
  const [dialog, setDialog] = useState<RecoveryDialog>();
  const [unavailable, setUnavailable] = useState<string>();
  const reportActionError = useCallback((error: unknown) => {
    // The row may already have disappeared by the time the command answers.
    if (error instanceof BackendError && error.code === 'not_found') setUnavailable(error.message);
  }, []);

  const current = useMemo(() => devices.find((device) => device.current), [devices]);
  const others = useMemo(
    () =>
      devices
        .filter((device) => !device.current)
        .sort((a, b) => (b.lastSeenTs ?? 0) - (a.lastSeenTs ?? 0)),
    [devices]
  );
  const {
    management,
    signOutHeld,
    failed: managementFailed,
    retry: retryManagement,
  } = useAccountManagement(
    others.map((device) => device.deviceId),
    listReady
  );
  const dashboard = management?.devices;
  const pickedIds = dashboard
    ? []
    : picked.filter((id) => others.some((device) => device.deviceId === id));

  const removedPick = !dashboard && pickedIds.length < picked.length;
  useEffect(() => {
    if (removedPick) setUnavailable('device not found');
    setPicked((ids) => {
      const remaining = dashboard ? [] : ids.filter((id) => others.some((d) => d.deviceId === id));
      return remaining.length === ids.length ? ids : remaining;
    });
  }, [dashboard, others, removedPick]);

  const togglePick = useCallback((deviceId: string) => {
    setUnavailable(undefined);
    setPicked((ids) =>
      ids.includes(deviceId) ? ids.filter((id) => id !== deviceId) : [...ids, deviceId]
    );
  }, []);
  const clearPicked = useCallback(() => setPicked([]), []);
  // The removal page is asked for again at the click, as every other action
  // on a device checks the homeserver's list when it is submitted: nothing
  // opens for a device that left since the page last asked. In a browser the
  // window opens at the click, while the click still allows it, and goes to
  // the page once the homeserver has answered.
  const removeAtProvider = useCallback(
    async (deviceId: string) => {
      setUnavailable(undefined);
      const page = openExternalUrlOnceKnown();
      const answer = await command('devices.accountManagement', {
        deviceIds: [deviceId],
      }).catch((error: unknown) => {
        page.cancel();
        throw error;
      });
      const url = answer.remove[deviceId];
      if (url) {
        await page.open(url);
        return;
      }
      page.cancel();
      if (answer.unreachable) {
        setUnavailable('Could not reach your homeserver to sign this device out.');
      } else if (answer.devices) setUnavailable('device not found');
      else retryManagement();
    },
    [command, retryManagement]
  );

  // What acts: proven now.
  const need = recoveryNeed(session);
  const verified = deviceVerification(session);
  // What is shown: the last read. A button for it is held while it is
  // checked again; when the answer differs, the page changes with it.
  const shownNeed = recoveryNeed(shown);
  const shownVerified = deviceVerification(shown);
  const messageKeys = status ?? (shownVerified && partial ? 'failed' : undefined);
  const verificationFailed = shown?.verificationError;
  const currentRowProof = shownVerified === true ? current?.verified : undefined;
  const verificationErrors = [
    unavailable,
    listFailed && 'Unexpected Error!',
    verificationFailed && verificationCheckDescription(true),
    devices.some((device) => device.verificationError) && 'Could not load device keys.',
  ]
    .filter(Boolean)
    .join(' ');
  const knownTrustLabel = shownVerified ? 'Verified' : 'Unverified';
  const knownTrustVariant = shownVerified ? 'Success' : 'Critical';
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
                data-rechecking={rechecking || undefined}
              >
                <Text size="L400">Security</Text>
                <SequenceCard
                  className={SequenceCardStyle}
                  variant="SurfaceVariant"
                  direction="Column"
                  gap="400"
                >
                  <SettingTile
                    stackActions={phone}
                    title="Device Verification"
                    description={
                      verificationErrors ||
                      (shownVerified &&
                        messageKeysDescription(messageKeys, recoveryError, partial)) ||
                      (shownNeed === 'damaged' && (
                        <span data-testid="identity-damaged">{DAMAGED_IDENTITY_NOTICE}</span>
                      )) ||
                      (shown?.identityReplaced &&
                        'Your identity was reset on another device. Verify this device again.') ||
                      (shownVerified === false
                        ? 'Verify this device to read your encrypted messages on it.'
                        : verificationCheckDescription())
                    }
                    after={
                      <Box gap="200" alignItems="Center" wrap={phone ? 'Wrap' : undefined}>
                        {rechecking && shownVerified !== undefined && <RecheckingMark />}
                        <Badge
                          variant={shownVerified === undefined ? 'Secondary' : knownTrustVariant}
                          fill="Soft"
                          radii="Pill"
                          outlined
                          data-testid="device-verification-badge"
                        >
                          <Text size="L400">
                            {shownVerified === undefined ? 'Unknown' : knownTrustLabel}
                          </Text>
                        </Badge>
                        {listFailed && (
                          <Button
                            size="300"
                            variant="Secondary"
                            fill="Soft"
                            radii="300"
                            onClick={() => command('devices.refresh', {}).catch(() => undefined)}
                          >
                            <Text size="B300">Try Again</Text>
                          </Button>
                        )}
                        {shownNeed && !verificationFailed && (
                          <Button
                            size="300"
                            radii="300"
                            variant={shownNeed === 'setup' ? 'Secondary' : 'Critical'}
                            fill="Soft"
                            // Held until the need is proven again: it opens
                            // only for the need as it is now.
                            disabled={need !== shownNeed}
                            onClick={() => {
                              if (need) setDialog(need === 'damaged' ? 'damagedReset' : need);
                            }}
                          >
                            <Text size="B300">
                              {(shownNeed === 'setup' && 'Set Up Recovery') ||
                                (shownNeed === 'damaged' && 'Reset') ||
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
                    device={{
                      ...current,
                      verified: shownVerified === false ? false : currentRowProof,
                      verificationError:
                        shownVerified !== false &&
                        (Boolean(verificationFailed) || current.verificationError),
                    }}
                    rechecking={rechecking || !listReady}
                    actionsHeld={!listReady}
                    onActionError={reportActionError}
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
              <LinkNewDeviceTile verified={shownVerified} />
              {!listReady && devices.length === 0 && (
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
                      canVerify={shownVerified === true}
                      verifyHeld={!listReady || verified !== true}
                      rechecking={!listReady || rechecking}
                      actionsHeld={!listReady}
                      onActionError={reportActionError}
                      removeUrl={management?.remove[device.deviceId]}
                      onRemoveAtProvider={removeAtProvider}
                      signOutHeld={
                        signOutHeld || (!!dashboard && !management?.remove[device.deviceId])
                      }
                    />
                  ))}
                  {managementFailed && (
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
                    <SignOutBar
                      // The confirmation belongs to this selection: picking
                      // or a real removal starts it over. A recheck of the
                      // list holds it (`held`) and never remounts it.
                      key={pickedIds.slice().sort().join(' ')}
                      deviceIds={pickedIds}
                      held={signOutHeld}
                      onDone={clearPicked}
                      onCancel={clearPicked}
                      onActionError={reportActionError}
                    />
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

/**
 * The devices the account is logged in on: this one, the others, whether
 * the account vouches for each, and signing the others out.
 */
export function Devices({ requestClose }: DevicesProps) {
  const account = useAccount();
  const signIn = useSignIn();
  return <DevicesForSignIn key={JSON.stringify([account, signIn])} requestClose={requestClose} />;
}
