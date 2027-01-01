import React, {
  ComponentProps,
  FormEventHandler,
  ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
  useId,
} from 'react';
import {
  Box,
  Button,
  Chip,
  Dialog,
  Header,
  Icon,
  IconButton,
  Icons,
  Overlay,
  OverlayBackdrop,
  Spinner,
  Text,
  color,
  config,
} from 'folds';
import { OverlayCenter } from '../../components/OverlayCenter';
import { DialogTrap } from '../../components/DialogTrap';
import { deviceVerification, recoveryNeed, verificationCheckDescription } from './recoveryNeed';
import { PasswordInput } from '../../components/password-input';
import { UiaStep, useUia } from '../../components/uia';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { setOverlayBackHandler } from '../../pages/client/androidBack';
import { useShownAbove } from '../../state/surfacesAbove';
import { useFrameAsOpened } from '../../hooks/useFrameAsOpened';
import { ACT, MeantPresses } from '../../hooks/useMeantPress';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import {
  Actions,
  PhonePage,
  PhonePageProps,
  Submit,
  pageEnd,
  pageFill,
} from '../../components/PhonePage';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { copyText } from '../../utils/dom';
import { saveFile } from '../../utils/desktop';
import { stopPropagation } from '../../utils/keyboard';
import {
  useAccount,
  useCommand,
  useStreamValue,
  useSessionVerification,
  useShownSessionVerification,
} from '../../../backend/hooks';
import { BackendError } from '../../../backend/client';
import type { BackupDeletionPlan, RecoveryKey, ResetProgress } from '../../../backend/protocol.gen';
import { hasCamera } from '../verification/qr';
import { BACKUP_DISABLED_EVENT, KEY_BACKUP_EVENT, backupChoice } from './backupChoice';
import { keyChangeReplaced } from './keyChange';
import { KEY_NOT_KEPT, KeyAttempt, KeyKept, keyKeptAfter } from './keyKept';
import { chosenPassphrase } from './passphrase';
import { BackupProgress } from './BackupProgress';
import { IDENTITY_REPLACED_NOTICE, messageKeysDescription } from './messageKeys';
import { useMessageKeys } from './MessageKeysProvider';
import { DIALOG_START } from '../../utils/dialogFocus';

/**
 * Whether the account is set not to use a key backup, here or in another
 * client. It is a setting, not what the homeserver holds: a backup made
 * before, or by a client that ignores it, may still be there, so what is
 * said from it never claims there is none. `undefined` while the setting is
 * read: what is said then holds either way.
 */
function useBackupTurnedOff(): boolean | undefined {
  const account = useAccount();
  const keyBackup = useStreamValue('accountData', { type: KEY_BACKUP_EVENT }, account);
  const unstable = useStreamValue('accountData', { type: BACKUP_DISABLED_EVENT }, account);
  return backupChoice(keyBackup, unstable);
}

export type RecoveryDialogProps = {
  title: string;
  /** Without it the dialog can only be left through what it shows. */
  onClose?: () => void;
  children: ReactNode;
  testId?: string;
  /** Told to the tests, for a dialog that goes through phases. */
  phase?: string;
  aboveClient?: boolean;
  /** Drawn large on the phone's page; the dialog has no room for it. */
  icon?: PhonePageProps['icon'];
  tone?: PhonePageProps['tone'];
};
function DesktopRecoveryDialog({
  title,
  onClose,
  children,
  testId,
  phase,
  aboveClient = false,
}: Omit<RecoveryDialogProps, 'icon' | 'tone'>) {
  // The focus trap keeps the options it was first given, while a dialog that
  // goes through phases changes whether and how it can be closed.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // Only Escape or a click outside closes the dialog: the trap deactivates
  // too when the dialog goes, as another takes its place, which is not the
  // user closing it.
  const dismissed = useRef(false);
  const [focusTrapOptions] = useState(() => ({
    onDeactivate: () => {
      if (!dismissed.current) return;
      dismissed.current = false;
      onCloseRef.current?.();
    },
    clickOutsideDeactivates: () => {
      dismissed.current = !!onCloseRef.current;
      return dismissed.current;
    },
    escapeDeactivates: (evt: KeyboardEvent) => {
      dismissed.current = !!onCloseRef.current && stopPropagation(evt);
      return dismissed.current;
    },
  }));
  useEffect(() => {
    if (!aboveClient) return undefined;
    return setOverlayBackHandler(
      () => {
        onCloseRef.current?.();
        return true;
      },
      { beforeModalHistory: true }
    );
  }, [aboveClient]);
  const dialog = (
    <Dialog
      role="dialog"
      aria-modal
      aria-label={title}
      variant="Surface"
      data-testid={testId}
      data-phase={phase}
    >
      <Header
        style={{ padding: `0 ${config.space.S200} 0 ${config.space.S400}` }}
        variant="Surface"
        size="500"
      >
        <Box grow="Yes">
          <Text size="H4">{title}</Text>
        </Box>
        {onClose && (
          <IconButton size="300" radii="300" onClick={onClose} aria-label="Close">
            <Icon src={Icons.Cross} />
          </IconButton>
        )}
      </Header>
      <Box style={{ padding: config.space.S400, paddingTop: 0 }} direction="Column" gap="400">
        {children}
      </Box>
    </Dialog>
  );

  return (
    <Overlay
      open
      style={aboveClient ? { zIndex: 10000 } : undefined}
      backdrop={<OverlayBackdrop />}
    >
      <OverlayCenter>
        <DialogTrap letsWritingGoOn={aboveClient} focusTrapOptions={focusTrapOptions}>
          {dialog}
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}

/**
 * One step of verifying or recovering: a dialog where there is room for one,
 * a full page on the phone.
 */
export function RecoveryDialog(props: RecoveryDialogProps) {
  const asPage = useFrameAsOpened(useScreenSizeContext() === ScreenSize.Mobile);
  const {
    title,
    onClose,
    children,
    testId = 'recovery-dialog',
    phase,
    aboveClient = false,
    icon = Icons.ShieldUser,
    tone,
  } = props;
  useShownAbove(aboveClient);
  if (asPage) {
    return (
      <PhonePage
        title={title}
        scope="recovery"
        onClose={onClose}
        icon={icon}
        tone={tone}
        above={aboveClient}
        testId={testId}
        phase={phase}
        boxed="300"
        fits
      >
        {children}
      </PhonePage>
    );
  }
  return (
    <DesktopRecoveryDialog
      title={title}
      onClose={onClose}
      testId={testId}
      phase={phase}
      aboveClient={aboveClient}
    >
      {children}
    </DesktopRecoveryDialog>
  );
}

/** The field of a recovery key or passphrase, told apart from a page as from a dialog. */
function SecretInput(props: ComponentProps<typeof PasswordInput>) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  return <PasswordInput {...props} variant={phone ? 'SurfaceVariant' : 'Background'} />;
}

const recoverFailure = (error: unknown): string => {
  // The key of an identity a reset replaced: the backend says what it did.
  if (error instanceof BackendError && error.code === 'not_found') return error.message;
  if (error instanceof BackendError && error.code === 'bad_request') {
    return 'That is not the recovery key or passphrase of this account.';
  }
  if (error instanceof BackendError && error.code === 'network') {
    return 'Could not reach the homeserver. Try again.';
  }
  return error instanceof Error ? error.message : 'Something went wrong.';
};

type UseAnotherDeviceProps = {
  onAsked: () => void;
  disabled?: boolean;
};
/**
 * Asks the account's other devices to verify this one. The verification
 * dialog takes over from there, wherever the user is.
 */
function UseAnotherDevice({ onAsked, disabled }: UseAnotherDeviceProps) {
  const command = useCommand();
  const [state, ask] = useAsyncCallback<void, unknown, []>(
    useCallback(async () => {
      await command('verification.request', { canScan: await hasCamera() });
      onAsked();
    }, [command, onAsked])
  );
  const asking = state.status === AsyncStatus.Loading;

  return (
    <>
      <Button
        type="button"
        variant="Secondary"
        fill="Soft"
        disabled={disabled || asking}
        before={asking && <Spinner size="200" variant="Secondary" />}
        onClick={() => ask().catch(() => undefined)}
      >
        <Text size="B400">Use Another Device</Text>
      </Button>
      {state.status === AsyncStatus.Error && (
        <Text size="T200" style={{ color: color.Critical.Main }}>
          <b>{state.error instanceof Error ? state.error.message : 'Something went wrong.'}</b>
        </Text>
      )}
    </>
  );
}

/**
 * Leaves the prompt a sign-in opens with the device unverified: the sidebar
 * keeps offering the verification.
 */
export const CONTINUE_FOR_NOW = 'Continue for now';

function ContinueForNow({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  return (
    <Box className={pageEnd} direction="Column" gap="100">
      <Button
        type="button"
        variant="Secondary"
        fill="None"
        disabled={disabled}
        onClick={onClick}
        data-testid="verify-later"
      >
        <Text size="B400">{CONTINUE_FOR_NOW}</Text>
      </Button>
      <Text size="T200" priority="300" align="Center">
        You can do this later from the shield in the sidebar.
      </Text>
    </Box>
  );
}

type VerifyWithRecoveryProps = {
  onClose: () => void;
  recoverKeys?: boolean;
  /** Shown at sign-in: offers to go on unverified. */
  onLater?: () => void;
};
/** Asks for the recovery key and opens the account's recovery with it. */
export function VerifyWithRecovery({
  onClose,
  recoverKeys = false,
  onLater,
}: VerifyWithRecoveryProps) {
  const id = useId();
  const command = useCommand();
  const backupOff = useBackupTurnedOff();
  const account = useAccount();
  // The phone's keyboard would cover the other way to verify, so it opens
  // only once the field is touched.
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const session = useSessionVerification(account);
  const replaced = session?.identityReplaced === true;
  const verified = deviceVerification(session);
  // Shown as last read while it is checked again: the dialog does not turn
  // to "checking" under the user. What it sends waits on `verified`.
  const shownVerified = deviceVerification(useShownSessionVerification(account));
  const checking = shownVerified === undefined;
  const onlyKeys = recoverKeys && shownVerified === true;
  const keys = useMessageKeys();
  const [state, recover] = useAsyncCallback<null, unknown, [string]>(
    useCallback((key) => command('crypto.recover', { key }), [command])
  );
  const recovering = state.status === AsyncStatus.Loading;
  const waitingForVerification =
    state.status === AsyncStatus.Success && verified !== true && !replaced;
  // While this device's verification is being checked, a recovery can still
  // be tried: it answers itself whether it could check the device.
  const loading = recovering || waitingForVerification;
  // This device verified, as the session proves it now, is shown as such,
  // also while the recovery goes on: it verifies the device first and reads
  // the key backup's key after, which can take long (Message Keys shows
  // that). A recovery that failed is never covered by it: its failure shows.
  // Recovering message keys on a verified device succeeds on its own answer.
  const succeeded =
    shownVerified === true &&
    (state.status === AsyncStatus.Success ||
      (!recoverKeys && (state.status === AsyncStatus.Idle || recovering)));

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (loading) return;
    const input = (evt.target as HTMLFormElement).keyInput as HTMLInputElement | undefined;
    // Sent as typed: a passphrase may begin or end with a space, and the
    // spaces in a recovery key do not matter.
    const key = input?.value;
    // The failure is shown from the state.
    if (key?.trim()) recover(key).catch(() => undefined);
  };

  if (succeeded) {
    return (
      <RecoveryDialog
        title="Device Verified"
        phase="done"
        onClose={onClose}
        icon={Icons.Check}
        tone="Success"
      >
        <Text size="T300" role="status">
          {messageKeysDescription(keys.status, keys.error, keys.partial)}
        </Text>
        {keys.progress && <BackupProgress {...keys.progress} />}
        <Actions>
          <Button {...DIALOG_START} variant="Primary" onClick={onClose}>
            <Text size="B400">Done</Text>
          </Button>
        </Actions>
      </RecoveryDialog>
    );
  }

  return (
    <RecoveryDialog
      title={
        (checking && 'Device Verification') ||
        (onlyKeys ? 'Recover Message Keys' : 'Verify This Device')
      }
      onClose={recovering ? undefined : onClose}
    >
      <Box as="form" className={pageFill} onSubmit={handleSubmit} direction="Column" gap="400">
        {replaced && (
          <Text size="T300" data-testid="identity-replaced">
            <b>{IDENTITY_REPLACED_NOTICE}</b>
          </Text>
        )}
        {checking && (
          <Text size="T300">{verificationCheckDescription(session?.verificationError)}</Text>
        )}
        {!checking &&
          (onlyKeys ? (
            <Text size="T300">
              Enter your <b>Recovery Key</b> or passphrase to recover your message keys.
            </Text>
          ) : (
            <Text size="T300">
              {backupOff === undefined && (
                <>
                  Enter your <b>Recovery Key</b> or passphrase to verify this device.
                </>
              )}
              {backupOff === true && (
                <>
                  Enter your <b>Recovery Key</b> or passphrase to verify this device. Message backup
                  is off. To read older messages, you may need another device to share its keys or a
                  key file you exported earlier.
                </>
              )}
              {backupOff === false && (
                <>
                  Enter your <b>Recovery Key</b> or passphrase to verify this device and read
                  messages covered by your backup.
                </>
              )}
            </Text>
          ))}
        <Box direction="Column" gap="100">
          <Text id={`${id}key`} size="L400">
            Recovery Key or Passphrase
          </Text>
          <SecretInput
            aria-labelledby={`${id}key`}
            name="keyInput"
            size="400"
            autoFocus={!phone || onlyKeys}
            required
            readOnly={loading}
          />
          {state.status === AsyncStatus.Error && (
            <Text size="T200" style={{ color: color.Critical.Main }}>
              <b>{recoverFailure(state.error)}</b>
            </Text>
          )}
          {waitingForVerification && !checking && (
            <Text size="T200" role="status">
              Waiting for the homeserver to confirm device verification.
            </Text>
          )}
        </Box>
        <Submit>
          <Button
            type="submit"
            variant="Primary"
            disabled={loading}
            before={recovering && <Spinner size="200" variant="Primary" fill="Solid" />}
          >
            <Text size="B400">{onlyKeys ? 'Recover' : 'Verify'}</Text>
          </Button>
        </Submit>
        {!onlyKeys && !checking && (
          <>
            <Text size="T300">Or compare emoji with one of your verified devices.</Text>
            <UseAnotherDevice onAsked={onClose} disabled={loading} />
          </>
        )}
        {onLater && !onlyKeys && <ContinueForNow onClick={onLater} disabled={recovering} />}
      </Box>
    </RecoveryDialog>
  );
}

export function MessageKeysDialog({
  onClose,
  openDevices,
}: {
  onClose: () => void;
  openDevices: () => void;
}) {
  const account = useAccount();
  const command = useCommand();
  // Shown as last read, also while it is checked again; Try Again, which
  // acts on it, is held until it is proven again.
  const session = useShownSessionVerification(account);
  const { status, rechecking, progress, error, partial, acknowledge } = useMessageKeys();
  const held = rechecking || session?.rechecking;
  const [recover, setRecover] = useState(false);
  // A restore that failed on its way is asked for again: the failure, or
  // the progress, shows from the key backup's stream.
  const [retryState, retry] = useAsyncCallback(
    useCallback(() => command('crypto.restoreBackup', {}), [command])
  );
  if (recover) return <VerifyWithRecovery onClose={onClose} recoverKeys />;
  const verified = deviceVerification(session);
  const needsHelp = verified && (status === 'stalled' || status === 'failed');
  const incomplete = session?.recovery === 'incomplete';
  // Keys that could not be read stay so: only a restore that did not get
  // through is tried again.
  const canRetry = needsHelp && status === 'failed' && !!error && !incomplete;
  const retrying = retryState.status === AsyncStatus.Loading;
  const unverified = session?.identityReplaced
    ? IDENTITY_REPLACED_NOTICE
    : 'Verify this device to recover your message keys.';
  return (
    <RecoveryDialog title="Message Keys" testId="message-keys-dialog" onClose={onClose}>
      <Text size="T300" role="status">
        {(verified === undefined && verificationCheckDescription(session?.verificationError)) ||
          (verified
            ? messageKeysDescription(status ?? (partial ? 'failed' : undefined), error, partial)
            : unverified)}
      </Text>
      {verified && progress && <BackupProgress {...progress} />}
      <Actions>
        {canRetry && (
          <Button
            variant="Secondary"
            disabled={retrying || held}
            before={retrying && <Spinner size="200" variant="Secondary" fill="Solid" />}
            onClick={() => {
              retry().catch(() => undefined);
            }}
          >
            <Text size="B400">Try Again</Text>
          </Button>
        )}
        {needsHelp && !canRetry && (
          <Button variant="Secondary" onClick={incomplete ? () => setRecover(true) : openDevices}>
            <Text size="B400">{incomplete ? 'Enter Recovery Key' : 'Open Devices'}</Text>
          </Button>
        )}
        <Button
          variant="Primary"
          onClick={() => {
            acknowledge?.();
            onClose();
          }}
        >
          <Text size="B400">Done</Text>
        </Button>
      </Actions>
    </RecoveryDialog>
  );
}

/** Said before a reset, and again before its new key is put in place. */
export const RESET_KEY_NOTICE =
  'Your old Recovery Key stops working once you save the new one. Messages whose keys could not be carried over to the new backup may be unreadable on new devices.';

type RecoveryKeyDisplayProps = {
  recoveryKey: string;
  onDone: () => void;
  /** While the key is put in place, after "I Have Saved It". */
  saving?: boolean;
  /** Shown under the buttons. */
  error?: string;
  /** Offers to keep the key in use instead. */
  onCancel?: () => void;
  /** The label of the button that calls `onCancel`. */
  cancelLabel?: string;
  /** Said above the key. */
  notice?: string;
  /** Closes without putting the key in place: it waits, and is shown again. */
  onLater?: () => void;
};
function RecoveryKeyDisplay({
  recoveryKey,
  onDone,
  saving,
  error,
  onCancel,
  cancelLabel,
  notice,
  onLater,
}: RecoveryKeyDisplayProps) {
  const [show, setShow] = useState(false);
  const backupOff = useBackupTurnedOff();

  // The dialog goes on only once the user holds a copy of the key: a save
  // that reported the file written, or a copy the clipboard took.
  const [held, setHeld] = useState<KeyKept>(KEY_NOT_KEPT);
  const [downloading, setDownloading] = useState(false);
  const attempt = (result: KeyAttempt) => setHeld((state) => keyKeptAfter(state, result));

  const handleDownload = () => {
    if (downloading) return;
    setDownloading(true);
    const blob = new Blob([recoveryKey], { type: 'text/plain;charset=us-ascii' });
    saveFile(blob, 'recovery-key.txt', { secret: true })
      .then(
        (saved) => attempt({ kind: saved ? 'saved' : 'saveCanceled' }),
        (failure: unknown) =>
          attempt({
            kind: 'saveFailed',
            message: failure instanceof Error ? failure.message : 'The file was not saved.',
          })
      )
      .finally(() => setDownloading(false));
  };

  const handleCopy = () => {
    copyText(recoveryKey).then((copied) => attempt({ kind: copied ? 'copied' : 'copyFailed' }));
  };

  return (
    <Box className={pageFill} direction="Column" gap="400">
      {notice && (
        <Text size="T300" data-testid="recovery-key-reset-notice">
          <b>{notice}</b>
        </Text>
      )}
      <Text size="T300">
        Store the Recovery Key in a safe place.{' '}
        {backupOff === undefined && 'You’ll need it to verify new devices.'}
        {backupOff === true &&
          'You’ll need it to verify new devices. Message backup is off, so the key alone may not restore older messages.'}
        {backupOff === false &&
          'You’ll need it to verify new devices and read messages covered by your backup.'}{' '}
        {onLater
          ? 'You can view this key again in Settings until you save it or close Dirac.'
          : 'You won’t be able to view this key again.'}
      </Text>
      <Box direction="Column" gap="100">
        <Text size="L400">Recovery Key</Text>
        <Box
          className={ContainerColor({ variant: 'SurfaceVariant' })}
          style={{ padding: config.space.S300, borderRadius: config.radii.R400 }}
          alignItems="Center"
          justifyContent="Center"
          gap="400"
        >
          <Text
            style={{ fontFamily: 'monospace' }}
            size="T200"
            priority="300"
            data-testid="recovery-key"
          >
            {show ? recoveryKey : recoveryKey.replace(/[^\s]/g, '*')}
          </Text>
          <Chip
            onClick={() => {
              // Shown, the key can be written down: that keeps it too.
              if (!show) attempt({ kind: 'shown' });
              setShow(!show);
            }}
            variant="Secondary"
            radii="Pill"
          >
            <Text size="B300">{show ? 'Hide' : 'Show'}</Text>
          </Chip>
        </Box>
      </Box>
      <Box className={pageEnd} direction="Column" gap="200">
        <Button onClick={handleCopy}>
          <Text size="B400">Copy</Text>
        </Button>
        <Button
          onClick={handleDownload}
          fill="Soft"
          disabled={downloading}
          before={downloading && <Spinner size="200" variant="Primary" fill="Soft" />}
        >
          <Text size="B400">Download</Text>
        </Button>
        {held.notice && (
          <Text
            size="T200"
            style={{ color: color.Critical.Main }}
            data-testid="recovery-key-notice"
          >
            <b>{held.notice}</b>
          </Text>
        )}
        {!held.kept && !held.notice && (
          <Text size="T200" priority="300" data-testid="recovery-key-hint">
            Download, copy or show the Recovery Key to go on.
          </Text>
        )}
        <Button
          onClick={onDone}
          variant="Secondary"
          fill="Soft"
          disabled={saving || !held.kept}
          before={saving && <Spinner size="200" variant="Secondary" fill="Soft" />}
        >
          <Text size="B400">I Have Saved It</Text>
        </Button>
        {onLater && (
          <Button onClick={onLater} variant="Secondary" fill="None" disabled={saving}>
            <Text size="B400">Not Now</Text>
          </Button>
        )}
        {onCancel && (
          <Button onClick={onCancel} variant="Secondary" fill="None" disabled={saving}>
            <Text size="B400">{cancelLabel ?? 'Keep My Old Key'}</Text>
          </Button>
        )}
      </Box>
      {error && (
        <Text size="T200" style={{ color: color.Critical.Main }}>
          <b>{error}</b>
        </Text>
      )}
    </Box>
  );
}

type NewKeyDialogProps = {
  title: string;
  testId?: string;
  phase?: string;
  recoveryKey: RecoveryKey;
  onClose: () => void;
  /** Offers to keep the key in use instead. */
  offerDrop?: boolean;
  /**
   * The new key of an identity reset: said what saving it ends, and offers
   * "Not Now" and to discard it.
   */
  reset?: boolean;
  /** Said after a failure that leaves the new key waiting. */
  retry: string;
  /** The key was shown before, in another window or earlier here. */
  shownBefore?: boolean;
};
/**
 * Shows a new Recovery Key. A key that waits beside the one in use, with a
 * `change`, is put in place by "I Have Saved It", and only the one this
 * dialog showed: a key another window replaced is said not to work.
 */
function NewKeyDialog({
  title,
  testId,
  phase,
  recoveryKey,
  onClose,
  offerDrop,
  reset,
  retry,
  shownBefore,
}: NewKeyDialogProps) {
  const command = useCommand();
  const { change } = recoveryKey;
  const [discarding, setDiscarding] = useState(false);
  const [keepState, keep] = useAsyncCallback(
    useCallback(async () => {
      if (change) await command('crypto.keepRecoveryKey', { change });
    }, [command, change])
  );
  const [dropState, drop] = useAsyncCallback(
    useCallback(async () => {
      if (change) await command('crypto.dropRecoveryKey', { change });
    }, [command, change])
  );
  const finishing =
    keepState.status === AsyncStatus.Loading || dropState.status === AsyncStatus.Loading;

  useEffect(() => {
    if (keepState.status === AsyncStatus.Success || dropState.status === AsyncStatus.Success) {
      onClose();
    }
  }, [keepState, dropState, onClose]);

  const failed =
    (keepState.status === AsyncStatus.Error && keepState.error) ||
    (dropState.status === AsyncStatus.Error && dropState.error);
  // Another window saved this key, which is the one in use now.
  if (failed && failed instanceof BackendError && failed.code === 'conflict') {
    return (
      <RecoveryDialog title={title} onClose={onClose} testId={testId} phase={phase}>
        <Box className={pageFill} direction="Column" gap="400">
          <Text size="T300" data-testid="recovery-key-kept-elsewhere">
            {failed.message}
          </Text>
          <Actions>
            <Button onClick={onClose} variant="Secondary" fill="Soft">
              <Text size="B400">Close</Text>
            </Button>
          </Actions>
        </Box>
      </RecoveryDialog>
    );
  }
  if (failed && keyChangeReplaced(failed)) {
    return (
      <RecoveryDialog title={title} onClose={onClose} testId={testId} phase={phase}>
        <Box className={pageFill} direction="Column" gap="400">
          <Text size="T300" data-testid="recovery-key-replaced">
            <b>This Recovery Key does not work: do not rely on it.</b>{' '}
            {failed instanceof Error && failed.message}
          </Text>
          <Actions>
            <Button onClick={onClose} variant="Secondary" fill="Soft">
              <Text size="B400">Close</Text>
            </Button>
          </Actions>
        </Box>
      </RecoveryDialog>
    );
  }
  if (discarding && change && !failed) {
    return (
      // While the key is discarded, closing leaves it to finish: the key
      // waits, or is gone, as the backend decides.
      <RecoveryDialog
        title={title}
        testId={testId}
        phase="discard"
        onClose={finishing ? onClose : undefined}
      >
        <Box className={pageFill} direction="Column" gap="400">
          <Text size="T300">
            Discard the new <b>Recovery Key</b>? Since you reset your identity, your old key can
            only unlock your old message backup. It can’t verify devices. You can finish setting up
            recovery later in Settings.
          </Text>
          <MeantPresses>
            <Actions>
              <Button
                {...ACT}
                variant="Critical"
                onClick={() => drop().catch(() => undefined)}
                disabled={finishing}
                before={finishing && <Spinner size="200" variant="Critical" fill="Solid" />}
              >
                <Text size="B400">Discard the New Key</Text>
              </Button>
              <Button
                variant="Secondary"
                fill="Soft"
                onClick={() => setDiscarding(false)}
                disabled={finishing}
              >
                <Text size="B400">Back</Text>
              </Button>
            </Actions>
          </MeantPresses>
        </Box>
      </RecoveryDialog>
    );
  }
  let cancel: (() => void) | undefined;
  if (change && reset) cancel = () => setDiscarding(true);
  else if (change && offerDrop) cancel = () => drop().catch(() => undefined);
  // The key is gone once the dialog closes, so only the buttons close it,
  // until the user said it is saved: what follows goes on when it closes. A
  // reset's key waits, and Settings shows it again.
  let notice: string | undefined;
  if (reset && change) {
    notice = shownBefore
      ? `This key was shown before, in another window or before a restart: save it if you have not. ${RESET_KEY_NOTICE}`
      : RESET_KEY_NOTICE;
  }
  return (
    <RecoveryDialog
      title={title}
      testId={testId}
      phase={phase}
      onClose={finishing ? onClose : undefined}
    >
      <RecoveryKeyDisplay
        recoveryKey={recoveryKey.recoveryKey}
        onDone={() => keep().catch(() => undefined)}
        onCancel={cancel}
        cancelLabel={reset ? 'Discard the New Key' : undefined}
        notice={notice}
        onLater={reset && change ? onClose : undefined}
        saving={finishing}
        error={
          failed
            ? `${failed instanceof Error ? failed.message : 'Something went wrong.'} ${retry}`
            : undefined
        }
      />
    </RecoveryDialog>
  );
}

export const DAMAGED_IDENTITY_NOTICE =
  'Your encryption identity on the homeserver is damaged, so this device cannot be verified with it. Reset your identity to use encryption here. People and devices that verified you will have to verify you again.';

type SetUpRecoveryProps = {
  onClose: () => void;
  /**
   * Recovery for the new identity of this device's own reset: not held on
   * the need to set recovery up (the backend finishes the reset).
   */
  afterReset?: boolean;
};
/** Turns recovery on for the account and shows the key it made, once. */
export function SetUpRecovery({ onClose, afterReset = false }: SetUpRecoveryProps) {
  const id = useId();
  const command = useCommand();
  const backupOff = useBackupTurnedOff();
  // Continue acts only on the need as it is proven now: while this device's
  // verification is checked again it waits, and an answer that removes the
  // need takes the form away for what to do instead. The backend refuses
  // recovery on a device that is not verified as well.
  const session = useSessionVerification(useAccount());
  const need = recoveryNeed(session);
  const checking = deviceVerification(session) === undefined;
  const held = !afterReset && need !== 'setup';
  const [next, setNext] = useState<'verify' | 'unverified' | 'damaged'>();
  const [state, enable] = useAsyncCallback<RecoveryKey, unknown, [string | undefined]>(
    useCallback(
      async (passphrase) =>
        command('crypto.enableRecovery', { passphrase: chosenPassphrase(passphrase) }),
      [command]
    )
  );
  const loading = state.status === AsyncStatus.Loading;

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (loading || held) return;
    const input = (evt.target as HTMLFormElement).passphraseInput as HTMLInputElement | undefined;
    enable(input?.value || undefined).catch(() => undefined);
  };

  if (state.status === AsyncStatus.Success) {
    // After a reset, the new key waits until it is saved.
    return (
      <NewKeyDialog
        title="Set Up Recovery"
        recoveryKey={state.data}
        onClose={onClose}
        reset={!!state.data.change}
        retry="The new key is not in place yet; try again."
      />
    );
  }
  if (next === 'verify') return <VerifyWithRecovery onClose={onClose} />;
  // eslint-disable-next-line no-use-before-define
  if (next === 'unverified') return <UnverifiedNotice onClose={onClose} />;
  // eslint-disable-next-line no-use-before-define
  if (next === 'damaged') return <DamagedIdentityNotice onClose={onClose} />;
  if (held && !checking && !loading) {
    // The answer read now leaves nothing to set up here.
    const notVerified = need === 'verify' || need === 'unverified';
    let text = 'Recovery is already set up for your account.';
    if (notVerified) {
      text = 'Verify this device before setting up recovery.';
    } else if (need === 'damaged') text = DAMAGED_IDENTITY_NOTICE;
    return (
      <RecoveryDialog title="Set Up Recovery" onClose={onClose} testId="setup-not-needed">
        <Text size="T300" role="status">
          {text}
        </Text>
        <Actions>
          {need ? (
            <Button variant="Primary" onClick={() => setNext(need)}>
              <Text size="B400">{need === 'damaged' ? 'Reset' : 'Verify This Device'}</Text>
            </Button>
          ) : (
            <Button variant="Primary" onClick={onClose}>
              <Text size="B400">Close</Text>
            </Button>
          )}
        </Actions>
      </RecoveryDialog>
    );
  }

  return (
    <RecoveryDialog title="Set Up Recovery" onClose={loading ? undefined : onClose}>
      <Box as="form" className={pageFill} onSubmit={handleSubmit} direction="Column" gap="400">
        <Text size="T300">
          {backupOff === undefined && (
            <>
              Generate a <b>Recovery Key</b> to verify new devices, even if you lose this one.
            </>
          )}
          {backupOff === true && (
            <>
              Generate a <b>Recovery Key</b> to verify new devices. Message backup is off. To read
              older messages on a new device, you may need another device to share its keys or a key
              file you exported earlier.
            </>
          )}
          {backupOff === false && (
            <>
              Generate a <b>Recovery Key</b> to verify new devices and read messages covered by your
              backup.
            </>
          )}{' '}
          You can also set a passphrase to use instead of the key.
        </Text>
        <Box direction="Column" gap="100">
          <Text id={`${id}passphrase`} size="L400">
            Passphrase (Optional)
          </Text>
          <SecretInput
            aria-labelledby={`${id}passphrase`}
            name="passphraseInput"
            size="400"
            readOnly={loading}
          />
        </Box>
        {held && checking && (
          <Text size="T200" priority="300" role="status">
            {verificationCheckDescription(session?.verificationError)}
          </Text>
        )}
        {state.status === AsyncStatus.Error && (
          <Text size="T200" style={{ color: color.Critical.Main }}>
            <b>{state.error instanceof Error ? state.error.message : 'Something went wrong.'}</b>
          </Text>
        )}
        <Actions>
          <Button
            type="submit"
            variant="Primary"
            disabled={loading || held}
            before={loading && <Spinner size="200" variant="Primary" fill="Solid" />}
          >
            <Text size="B400">Continue</Text>
          </Button>
        </Actions>
      </Box>
    </RecoveryDialog>
  );
}

type FinishResetProps = {
  onClose: () => void;
};
/**
 * Finishes an identity reset this device holds the new identity of: shows
 * the new key another window was shown, while the backend still holds it,
 * or sets recovery up for the new identity.
 */
export function FinishReset({ onClose }: FinishResetProps) {
  const command = useCommand();
  const [state, load] = useAsyncCallback(
    useCallback(() => command('crypto.stagedRecoveryKey', {}), [command])
  );
  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);
  // Once a read failed, its dialog stays while the key is read again, and
  // can be closed meanwhile.
  const [failedOnce, setFailedOnce] = useState(false);
  useEffect(() => {
    if (state.status === AsyncStatus.Error) setFailedOnce(true);
  }, [state]);
  const reading = state.status === AsyncStatus.Loading;

  if (state.status === AsyncStatus.Success && state.data.key) {
    return (
      <NewKeyDialog
        title="Finish Setting Up Recovery"
        testId="finish-reset"
        phase="key"
        recoveryKey={state.data.key}
        onClose={onClose}
        reset
        shownBefore
        retry="The new key is not in place yet; try again."
      />
    );
  }
  // A key that could not be read may still be waiting: none is made
  // until it is read.
  if (state.status === AsyncStatus.Error || (failedOnce && reading)) {
    return (
      <RecoveryDialog title="Finish Setting Up Recovery" onClose={onClose} testId="finish-reset">
        <Box className={pageFill} direction="Column" gap="400">
          {state.status === AsyncStatus.Error && (
            <Text size="T200" style={{ color: color.Critical.Main }}>
              <b>
                {state.error instanceof Error ? state.error.message : 'Something went wrong.'} Try
                again.
              </b>
            </Text>
          )}
          <Actions>
            <Button
              variant="Secondary"
              fill="Soft"
              disabled={reading}
              before={reading && <Spinner size="200" variant="Secondary" fill="Soft" />}
              onClick={() => load().catch(() => undefined)}
            >
              <Text size="B400">Try Again</Text>
            </Button>
          </Actions>
        </Box>
      </RecoveryDialog>
    );
  }
  if (state.status === AsyncStatus.Success) {
    return <SetUpRecovery onClose={onClose} afterReset />;
  }
  return null;
}

/** How long a reset is checked before the page offers to give up on it. */
const CHECKING_PATIENCE_MS = 60_000;

type ResetProgressNoticeProps = {
  progress: ResetProgress;
  /** Names the reset for `crypto.cancelReset`. */
  resetId?: number;
  /** Opens the dialog that finishes the reset, see `FinishReset`. */
  onFinish: () => void;
  /** Opens the reset dialog, for a new reset. */
  onReset: () => void;
};
/** Where an identity reset this device started stands, and what is left. */
export function ResetProgressNotice({
  progress,
  resetId,
  onFinish,
  onReset,
}: ResetProgressNoticeProps) {
  const command = useCommand();
  // Only the reset shown is canceled: one another window started since
  // is not.
  const [cancelState, cancel] = useAsyncCallback(
    useCallback(async () => {
      if (resetId === undefined) return;
      await command('crypto.cancelReset', { resetId });
    }, [command, resetId])
  );
  // A new reset waits until the one under way is given up.
  const startOver = () =>
    cancel()
      .then(onReset)
      .catch(() => undefined);
  const cancelling = cancelState.status === AsyncStatus.Loading;
  const [patient, setPatient] = useState(true);
  useEffect(() => {
    setPatient(true);
    if (progress !== 'checking') return undefined;
    const timer = window.setTimeout(() => setPatient(false), CHECKING_PATIENCE_MS);
    return () => window.clearTimeout(timer);
  }, [progress]);

  const dismiss = (label: string) => (
    <Button
      {...ACT}
      size="300"
      radii="300"
      variant="Secondary"
      fill="Soft"
      disabled={cancelling}
      before={cancelling && <Spinner size="100" variant="Secondary" fill="Soft" />}
      onClick={() => cancel().catch(() => undefined)}
    >
      <Text size="B300">{label}</Text>
    </Button>
  );

  return (
    // It comes into the page by itself, and its buttons once the homeserver was waited for.
    <MeantPresses comes offered={`${progress} ${patient}`}>
      <Box direction="Column" gap="200" data-testid="reset-progress" data-progress={progress}>
        {progress === 'checking' && (
          <Box gap="200" alignItems="Center">
            <Spinner size="100" variant="Secondary" />
            <Text size="T300">
              Checking the reset with your homeserver. Your identity changes only once it confirms
              the new one.
            </Text>
          </Box>
        )}
        {progress === 'checking' && !patient && (
          <Box gap="200" wrap="Wrap">
            <Button
              size="300"
              radii="300"
              variant="Critical"
              fill="Soft"
              disabled={cancelling}
              onClick={startOver}
              {...ACT}
            >
              <Text size="B300">Try Again</Text>
            </Button>
            {dismiss('Cancel the Reset')}
          </Box>
        )}
        {progress === 'unconfirmed' && (
          <Box direction="Column" gap="200">
            <Text size="T300">
              Your homeserver hasn’t returned the new identity, so Dirac couldn’t confirm the reset.
              Try again or cancel the reset.
            </Text>
            <Box gap="200" wrap="Wrap">
              <Button
                size="300"
                radii="300"
                variant="Critical"
                fill="Soft"
                disabled={cancelling}
                onClick={startOver}
                {...ACT}
              >
                <Text size="B300">Try Again</Text>
              </Button>
              {dismiss('Cancel the Reset')}
            </Box>
          </Box>
        )}
        {progress === 'finishRecovery' && (
          <Box gap="200" alignItems="Center" wrap="Wrap">
            <Text size="T300">
              This device holds your new identity. Finish setting up recovery.
            </Text>
            <Button size="300" radii="300" variant="Primary" fill="Soft" onClick={onFinish}>
              <Text size="B300">Finish Setting Up Recovery</Text>
            </Button>
          </Box>
        )}
        {progress === 'changedElsewhere' && (
          <Box gap="200" alignItems="Center" wrap="Wrap">
            <Text size="T300">
              Your identity was changed on another device. Verify this device to continue.
            </Text>
            {dismiss('Dismiss')}
          </Box>
        )}
        {progress === 'refused' && (
          <Box gap="200" alignItems="Center" wrap="Wrap">
            <Text size="T300">
              Your homeserver rejected the reset. Your identity hasn’t changed.
            </Text>
            {dismiss('Dismiss')}
          </Box>
        )}
        {cancelState.status === AsyncStatus.Error && (
          <Text size="T200" style={{ color: color.Critical.Main }}>
            <b>
              {cancelState.error instanceof Error
                ? cancelState.error.message
                : 'Something went wrong.'}
            </b>
          </Text>
        )}
      </Box>
    </MeantPresses>
  );
}

type ChangeRecoveryKeyProps = {
  onClose: () => void;
};
/** Gives recovery a new key in place of the old one, and shows it once. */
export function ChangeRecoveryKey({ onClose }: ChangeRecoveryKeyProps) {
  const id = useId();
  const command = useCommand();
  const [state, change] = useAsyncCallback<RecoveryKey, unknown, [string | undefined]>(
    useCallback(
      async (passphrase) =>
        command('crypto.changeRecoveryKey', { passphrase: chosenPassphrase(passphrase) }),
      [command]
    )
  );
  const loading = state.status === AsyncStatus.Loading;
  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (loading) return;
    const input = (evt.target as HTMLFormElement).passphraseInput as HTMLInputElement | undefined;
    change(input?.value || undefined).catch(() => undefined);
  };

  if (state.status === AsyncStatus.Success) {
    // The old key works until the new one is kept, after the user saved it.
    return (
      <NewKeyDialog
        title="Change Recovery Key"
        testId="change-recovery-key"
        recoveryKey={state.data}
        onClose={onClose}
        offerDrop
        retry="Your old Recovery Key still works; try again."
      />
    );
  }

  return (
    <RecoveryDialog
      title="Change Recovery Key"
      onClose={loading ? undefined : onClose}
      testId="change-recovery-key"
    >
      <Box as="form" className={pageFill} onSubmit={handleSubmit} direction="Column" gap="400">
        <Text size="T300">
          Generate a new <b>Recovery Key</b>. Once you have saved it, your old Recovery Key and
          passphrase stop working; your encrypted messages and your devices stay as they are. You
          can also set a passphrase to use instead of the key.
        </Text>
        <Box direction="Column" gap="100">
          <Text id={`${id}passphrase`} size="L400">
            Passphrase (Optional)
          </Text>
          <SecretInput
            aria-labelledby={`${id}passphrase`}
            name="passphraseInput"
            size="400"
            readOnly={loading}
          />
        </Box>
        {state.status === AsyncStatus.Error && (
          <Text size="T200" style={{ color: color.Critical.Main }}>
            <b>{state.error instanceof Error ? state.error.message : 'Something went wrong.'}</b>
          </Text>
        )}
        <Actions>
          <Button
            type="submit"
            variant="Primary"
            disabled={loading}
            before={loading && <Spinner size="200" variant="Primary" fill="Solid" />}
          >
            <Text size="B400">Continue</Text>
          </Button>
        </Actions>
      </Box>
    </RecoveryDialog>
  );
}

type DeleteMessageBackupProps = {
  onClose: () => void;
};
/**
 * Deletes the account's message backup on the homeserver, and nothing else:
 * recovery, the recovery key and the account's backup setting stay. What is
 * deleted is what the backend read when the dialog opened, and the delete is
 * handed back that read: the backend deletes nothing unless the homeserver's
 * backup still has that version and key, and otherwise says what is there
 * now, to confirm again. It can always be closed: a deletion under way goes
 * on.
 */
export function DeleteMessageBackup({ onClose }: DeleteMessageBackupProps) {
  const command = useCommand();
  const backupOff = useBackupTurnedOff();
  const [plan, setPlan] = useState<BackupDeletionPlan>();
  const [changed, setChanged] = useState(false);
  const [read, readPlan] = useAsyncCallback(
    useCallback(async () => {
      const now = await command('crypto.backupDeletionPlan', {});
      setPlan(now);
      return now;
    }, [command])
  );
  useEffect(() => {
    readPlan().catch(() => undefined);
  }, [readPlan]);
  const confirmed = plan?.kind === 'delete' ? plan : undefined;
  const [state, deleteBackup] = useAsyncCallback(
    useCallback(async () => {
      if (!confirmed) throw new Error('The message backup is not read yet.');
      const { version, publicKey } = confirmed;
      const deletion = await command('crypto.deleteBackup', { version, publicKey });
      if (deletion.kind === 'changed') {
        setChanged(true);
        setPlan(deletion.now);
      }
      return deletion;
    }, [command, confirmed])
  );
  const loading = state.status === AsyncStatus.Loading;
  const deleted = state.status === AsyncStatus.Success && state.data.kind === 'deleted';
  const reading = read.status === AsyncStatus.Loading || read.status === AsyncStatus.Idle;

  useEffect(() => {
    // An unclear answer: what is there now is read again.
    if (state.status === AsyncStatus.Error) readPlan().catch(() => undefined);
  }, [state, readPlan]);

  let phase = 'reading';
  if (deleted) phase = 'deleted';
  else if (read.status === AsyncStatus.Error) phase = 'read-failed';
  else if (plan?.kind === 'none') phase = 'none';
  else if (plan?.kind === 'unreadable') phase = 'unreadable';
  else if (confirmed) phase = changed ? 'changed' : 'confirm';

  return (
    <RecoveryDialog
      title="Delete Message Backup"
      tone="Critical"
      onClose={onClose}
      testId="delete-message-backup"
      phase={phase}
    >
      <Box className={pageFill} direction="Column" gap="400">
        {/* The backup is read while this is open, and can be another one than the one confirmed. */}
        <MeantPresses offered={`${phase} ${confirmed?.version} ${confirmed?.publicKey}`}>
          {deleted && (
            <Text size="T300" data-testid="backup-deleted">
              {backupOff === true
                ? 'Deleted. Message backup is off, so no device makes a new one.'
                : 'Deleted. This device will not make a new backup on its own. Your other devices ' +
                  'may make a new, empty backup when they next start, because message backup is ' +
                  'on for your account.'}
            </Text>
          )}
          {!deleted && phase === 'read-failed' && (
            <>
              <Text size="T300" style={{ color: color.Critical.Main }}>
                <b>Couldn’t load the backup details. Try again.</b>
              </Text>
              <Button
                variant="Secondary"
                fill="Soft"
                onClick={() => readPlan().catch(() => undefined)}
              >
                <Text size="B400">Try Again</Text>
              </Button>
            </>
          )}
          {!deleted && phase === 'reading' && <Spinner size="400" variant="Secondary" />}
          {!deleted && phase === 'none' && (
            <Text size="T300">
              {changed && 'Your backup changed after you confirmed. Nothing was deleted. '}
              No message backup to delete.
            </Text>
          )}
          {!deleted && plan?.kind === 'unreadable' && phase === 'unreadable' && (
            <Text size="T300" data-testid="backup-unreadable">
              {changed && 'Your backup changed after you confirmed. '}
              Dirac can’t read the key for backup <b>{plan.version}</b> to confirm it’s the one you
              selected. Nothing was deleted. You can delete the backup in another Matrix app.
            </Text>
          )}
          {state.status === AsyncStatus.Error && (
            <Text size="T200" style={{ color: color.Critical.Main }}>
              <b>{state.error instanceof Error ? state.error.message : 'Something went wrong.'}</b>
            </Text>
          )}
          {!deleted && confirmed && (phase === 'confirm' || phase === 'changed') && (
            <>
              {changed && (
                <Text size="T300" style={{ color: color.Warning.Main }}>
                  <b>
                    Your backup changed after you confirmed. Nothing was deleted. Review the current
                    backup below.
                  </b>
                </Text>
              )}
              <Text size="T300">
                Delete message backup <b>{confirmed.version}</b>? New devices may lose access to
                messages whose keys are only in this backup. Your <b>Recovery Key</b> will still
                verify your identity. If someone else may have it, reset your identity. A device may
                create another backup automatically. Closing this dialog won’t stop deletion.
              </Text>
              <Actions>
                <Button
                  {...ACT}
                  variant="Critical"
                  disabled={loading || reading}
                  onClick={() => deleteBackup().catch(() => undefined)}
                  before={loading && <Spinner size="200" variant="Critical" fill="Solid" />}
                >
                  <Text size="B400">Delete Backup</Text>
                </Button>
              </Actions>
            </>
          )}
          {(deleted || phase === 'none' || phase === 'unreadable') && (
            <Actions>
              <Button variant="Secondary" fill="Soft" onClick={onClose}>
                <Text size="B400">Close</Text>
              </Button>
            </Actions>
          )}
        </MeantPresses>
      </Box>
    </RecoveryDialog>
  );
}

type SetUpMessageBackupProps = {
  onClose: () => void;
};
/**
 * Makes a new message backup for an account whose recovery has none, as
 * after one was deleted; its key is stored with recovery, which the
 * Recovery Key or passphrase opens.
 */
export function SetUpMessageBackup({ onClose }: SetUpMessageBackupProps) {
  const command = useCommand();
  const [state, setUp] = useAsyncCallback(
    useCallback((key: string) => command('crypto.setUpBackup', { key }), [command])
  );
  const loading = state.status === AsyncStatus.Loading;

  useEffect(() => {
    if (state.status === AsyncStatus.Success) onClose();
  }, [state, onClose]);

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (loading) return;
    const input = (evt.target as HTMLFormElement).keyInput as HTMLInputElement | undefined;
    if (input?.value) setUp(input.value).catch(() => undefined);
  };

  return (
    <RecoveryDialog title="Set Up Message Backup" onClose={onClose} testId="set-up-message-backup">
      <Box as="form" className={pageFill} onSubmit={handleSubmit} direction="Column" gap="400">
        <Text size="T300">
          Enter your <b>Recovery Key</b> or passphrase to start backing up message keys on your
          homeserver again. Dirac saves the new backup key with your recovery information.
        </Text>
        <SecretInput
          name="keyInput"
          aria-label="Recovery Key or Passphrase"
          size="400"
          readOnly={loading}
          required
        />
        {state.status === AsyncStatus.Error && (
          <Text size="T200" style={{ color: color.Critical.Main }}>
            <b>{state.error instanceof Error ? state.error.message : 'Something went wrong.'}</b>
          </Text>
        )}
        <Actions>
          <Button
            type="submit"
            variant="Primary"
            disabled={loading}
            before={loading && <Spinner size="200" variant="Primary" fill="Solid" />}
          >
            <Text size="B400">Set Up</Text>
          </Button>
        </Actions>
      </Box>
    </RecoveryDialog>
  );
}

/** Said where the verification state shows while `identityDamaged` is set. */

type ResetIdentityProps = {
  onClose: () => void;
  /**
   * The reset the damaged-identity notice offers: it closes when the damage
   * goes before the reset was sent, and the backend does it only while the
   * homeserver still serves an identity that does not validate.
   */
  onlyIfDamaged?: boolean;
  /**
   * The account's first identity: no warning about replacing one, and the
   * backend refuses if the homeserver serves an identity after all.
   */
  firstSetup?: boolean;
};
/**
 * Gives the account a new identity, with new recovery, for someone who has
 * lost the recovery key and every device to verify with.
 */
export function ResetIdentity({ onClose, onlyIfDamaged, firstSetup = false }: ResetIdentityProps) {
  const id = useId();
  const command = useCommand();
  const account = useAccount();
  const session = useSessionVerification(account);
  const progress = session?.resetProgress;
  const damaged = session?.identityDamaged === true;
  const [finishing, setFinishing] = useState(false);
  // Set when this dialog hands over to the one that finishes the reset: the
  // dialog that goes then is not closed by the user.
  const handingOver = useRef(false);
  const [confirmed, setConfirmed] = useState(firstSetup);
  const { question, run } = useUia();
  // Resolves to the new recovery key, or to nothing when the user gave up
  // on what the homeserver asked.
  const [state, reset] = useAsyncCallback<RecoveryKey | undefined, unknown, [string | undefined]>(
    useCallback(
      async (passphrase) => {
        const chosen = chosenPassphrase(passphrase);
        const result = await run((onAsk) =>
          command(
            'crypto.resetIdentity',
            {
              passphrase: chosen,
              onlyIfDamaged: onlyIfDamaged === true,
              ...(firstSetup ? { firstSetup } : {}),
            },
            { onAsk }
          )
        );
        // Giving up leaves the account as it was, and closes the dialog.
        if (!result) onClose();
        return result;
      },
      [command, run, onClose, onlyIfDamaged, firstSetup]
    )
  );
  const loading = state.status === AsyncStatus.Loading;
  const title = firstSetup ? 'Set Up Device Verification' : 'Reset Device Verification';
  // Offered for a damaged identity, and the damage went before the reset was
  // sent: there is nothing to reset any more.
  const sent = state.status !== AsyncStatus.Idle;
  useEffect(() => {
    if (onlyIfDamaged && !damaged && !sent && !finishing) onClose();
  }, [onlyIfDamaged, damaged, sent, finishing, onClose]);
  // Closed while the homeserver was still working on it. The reset goes on,
  // and the dialog comes back to show the new key, or why there is none.
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    if (!dismissed || state.status === AsyncStatus.Loading) return;
    if (state.status === AsyncStatus.Error) setDismissed(false);
    else if (state.status !== AsyncStatus.Success || !state.data) onClose();
  }, [dismissed, state, onClose]);
  // Asked again while out of sight, after a wrong answer: give up.
  useEffect(() => {
    if (dismissed && question && !question.busy) question.answer(null);
  }, [dismissed, question]);
  const close = () => {
    if (handingOver.current) return;
    // Closing while the homeserver asks gives up, and the account stays
    // as it was.
    if (question && !question.busy) {
      question.answer(null);
      return;
    }
    if (loading) setDismissed(true);
    else onClose();
  };

  if (state.status === AsyncStatus.Success && state.data) {
    // The old key and backup recover what they did until this key is saved.
    return (
      <NewKeyDialog
        title={title}
        testId="reset-dialog"
        phase="key"
        recoveryKey={state.data}
        onClose={onClose}
        reset={!firstSetup}
        retry="The new key is not in place yet; try again."
      />
    );
  }

  if (dismissed) return null;
  if (finishing) return <FinishReset onClose={onClose} />;

  // A reset another window made meanwhile is that window's to finish: it
  // shows the key, and the refusal here says so.
  const elsewhere =
    state.status === AsyncStatus.Error &&
    state.error instanceof BackendError &&
    state.error.code === 'conflict';
  // After a failure, the reset may still be under way: its keys went out,
  // and the homeserver's answer was lost. Settings follows it, and no new
  // reset starts until it is settled.
  const pending = state.status === AsyncStatus.Error && progress === 'checking';
  const finish = state.status === AsyncStatus.Error && progress === 'finishRecovery' && !elsewhere;
  let failure: string | undefined;
  if (state.status === AsyncStatus.Error) {
    const { error } = state;
    if (pending)
      failure =
        'Your homeserver has not confirmed the new identity yet. Dirac keeps checking, and Settings shows when it is done.';
    else if (finish) failure = 'The new identity is in place. Finish setting up its recovery.';
    else if (error instanceof BackendError && error.code === 'unsupported')
      failure =
        'Your homeserver wants the reset confirmed in your account settings, which Dirac cannot open yet. Your account was not changed.';
    else failure = (error instanceof Error && error.message) || 'Something went wrong.';
  }
  const failureText = failure && (
    <Text size="T200" style={{ color: color.Critical.Main }}>
      <b>{failure}</b>
    </Text>
  );

  if (!confirmed) {
    return (
      <RecoveryDialog
        title={title}
        onClose={onClose}
        testId="reset-dialog"
        phase="warning"
        tone="Critical"
      >
        <Box direction="Column" gap="200">
          <Text size="H1">✋🧑‍🚒🤚</Text>
          <Text size="T300">Resetting device verification is permanent.</Text>
          <Text size="T300">
            If you can still use your <b>Recovery Key</b>, passphrase or a verified device, try that
            first. Resetting alerts people who verified you and replaces your message backup.
          </Text>
          <Text size="T300">{RESET_KEY_NOTICE}</Text>
          <Text size="T300">
            Your other devices stay signed in, and each has to be verified again.
          </Text>
        </Box>
        <Actions>
          <Button variant="Critical" onClick={() => setConfirmed(true)}>
            <Text size="B400">Reset</Text>
          </Button>
        </Actions>
      </RecoveryDialog>
    );
  }

  if (question && !dismissed) {
    return (
      <RecoveryDialog
        title="Confirm It Is You"
        onClose={close}
        testId="reset-dialog"
        phase={question.stage?.fallback ? 'confirm' : 'password'}
      >
        <UiaStep question={question} action="accepts the new identity" submit="Reset" />
      </RecoveryDialog>
    );
  }

  const handleSetup: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (loading) return;
    const input = (evt.target as HTMLFormElement).passphraseInput as HTMLInputElement | undefined;
    reset(input?.value || undefined).catch(() => undefined);
  };
  return (
    <RecoveryDialog title={title} onClose={close} testId="reset-dialog" phase="setup">
      <Box as="form" className={pageFill} onSubmit={handleSetup} direction="Column" gap="400">
        <Text size="T300">
          Generate a new <b>Recovery Key</b> so you can verify a device without using another one.
          You can also set a passphrase to use instead of the key.
        </Text>
        <Box direction="Column" gap="100">
          <Text id={`${id}passphrase`} size="L400">
            Passphrase (Optional)
          </Text>
          <SecretInput
            aria-labelledby={`${id}passphrase`}
            name="passphraseInput"
            size="400"
            readOnly={loading}
          />
        </Box>
        {failureText}
        {/* One comes where the other was, as another window or the homeserver settles it. */}
        <MeantPresses offered={finish ? 'finish' : 'reset'}>
          <Actions>
            {finish ? (
              <Button
                variant="Primary"
                onClick={() => {
                  handingOver.current = true;
                  setFinishing(true);
                }}
              >
                <Text size="B400">Finish Setting Up Recovery</Text>
              </Button>
            ) : (
              <Button
                {...ACT}
                type="submit"
                variant="Critical"
                disabled={loading || pending}
                before={loading && <Spinner size="200" variant="Critical" fill="Solid" />}
              >
                <Text size="B400">Continue</Text>
              </Button>
            )}
          </Actions>
        </MeantPresses>
      </Box>
    </RecoveryDialog>
  );
}

type DamagedIdentityNoticeProps = {
  onClose: () => void;
  onResolved?: () => void;
  /** Shown at sign-in: closing goes on with the device unverified. */
  atSignIn?: boolean;
};
/**
 * Tells the user that the identity their homeserver serves does not
 * validate, and offers the reset, the one way on from there.
 */
export function DamagedIdentityNotice({
  onClose,
  onResolved = onClose,
  atSignIn = false,
}: DamagedIdentityNoticeProps) {
  const account = useAccount();
  const damaged = useSessionVerification(account)?.identityDamaged === true;
  const [resetting, setResetting] = useState(false);
  // The notice goes with the damage: once the homeserver serves an identity
  // that validates, or none, there is nothing to reset any more.
  useEffect(() => {
    if (!damaged && !resetting) onResolved();
  }, [damaged, resetting, onResolved]);
  if (resetting) return <ResetIdentity onClose={onClose} onlyIfDamaged />;
  if (!damaged) return null;
  return (
    <RecoveryDialog title="Damaged Identity" onClose={onClose} tone="Critical">
      <Text size="T300" data-testid="identity-damaged">
        {DAMAGED_IDENTITY_NOTICE}
      </Text>
      <Actions>
        <Button onClick={() => setResetting(true)} variant="Critical" fill="Soft">
          <Text size="B400">Reset</Text>
        </Button>
        {atSignIn ? (
          <ContinueForNow onClick={onClose} />
        ) : (
          <Button onClick={onClose} variant="Secondary" fill="Soft">
            <Text size="B400">Close</Text>
          </Button>
        )}
      </Actions>
    </RecoveryDialog>
  );
}

type UnverifiedNoticeProps = {
  onClose: () => void;
  /** Shown at sign-in: closing goes on with the device unverified. */
  atSignIn?: boolean;
  /** Told when the user starts the first setup. */
  onSetUp?: () => void;
};
/**
 * For a device that is not verified on an account without recovery. An
 * account with no identity at all, as when its first setup did not go
 * through, is offered to set it up here, as v1.9.3's Enable did.
 */
export function UnverifiedNotice({ onClose, atSignIn = false, onSetUp }: UnverifiedNoticeProps) {
  const account = useAccount();
  const session = useSessionVerification(account);
  const missing = session?.identityMissing === true;
  const [settingUp, setSettingUp] = useState(false);
  if (settingUp) return <ResetIdentity onClose={onClose} firstSetup />;
  if (deviceVerification(session) === undefined) {
    return (
      <RecoveryDialog title="Device Verification" onClose={onClose}>
        <Text size="T300" role="status">
          {verificationCheckDescription(session?.verificationError)}
        </Text>
        <Actions>
          {atSignIn ? (
            <ContinueForNow onClick={onClose} />
          ) : (
            <Button onClick={onClose} variant="Secondary" fill="Soft">
              <Text size="B400">Close</Text>
            </Button>
          )}
        </Actions>
      </RecoveryDialog>
    );
  }
  if (missing) {
    return (
      <RecoveryDialog title="Set Up Device Verification" onClose={onClose} testId="first-setup">
        <Text size="T300">
          Your account has no device verification yet, so this device cannot be verified and your
          encrypted messages cannot be recovered on new devices.
        </Text>
        <Text size="T300">
          Set it up now: you get a <b>Recovery Key</b> to verify your other devices with.
        </Text>
        <Actions>
          <Button
            variant="Primary"
            onClick={() => {
              onSetUp?.();
              setSettingUp(true);
            }}
            data-testid="first-setup-start"
          >
            <Text size="B400">Set Up</Text>
          </Button>
          {atSignIn ? (
            <ContinueForNow onClick={onClose} />
          ) : (
            <Button onClick={onClose} variant="Secondary" fill="Soft">
              <Text size="B400">Close</Text>
            </Button>
          )}
        </Actions>
      </RecoveryDialog>
    );
  }
  return (
    <RecoveryDialog title="Unverified Device" onClose={onClose} tone="Warning">
      <Text size="T300">
        This device is not verified, and your account has no recovery key to verify it with.
        Encrypted messages from before this login cannot be read here.
      </Text>
      <Text size="T300">
        Compare the emoji here with those on a verified device of yours. Confirm only if they match
        in order.
      </Text>
      <Actions>
        <UseAnotherDevice onAsked={onClose} />
        {atSignIn ? (
          <ContinueForNow onClick={onClose} />
        ) : (
          <Button onClick={onClose} variant="Secondary" fill="Soft">
            <Text size="B400">Close</Text>
          </Button>
        )}
      </Actions>
    </RecoveryDialog>
  );
}
