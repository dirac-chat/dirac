import React, { FormEventHandler, ReactNode, useCallback, useState } from 'react';
import FocusTrap from 'focus-trap-react';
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
  OverlayCenter,
  Spinner,
  Text,
  color,
  config,
} from 'folds';
import { PasswordInput } from '../../components/password-input';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { copyToClipboard } from '../../utils/dom';
import { saveFile } from '../../utils/desktop';
import { stopPropagation } from '../../utils/keyboard';
import { useCommand } from '../../../backend/hooks';
import { BackendError } from '../../../backend/client';

type RecoveryDialogProps = {
  title: string;
  /** Without it the dialog can only be left through what it shows. */
  onClose?: () => void;
  children: ReactNode;
};
function RecoveryDialog({ title, onClose, children }: RecoveryDialogProps) {
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: onClose,
            clickOutsideDeactivates: !!onClose,
            escapeDeactivates: onClose ? stopPropagation : false,
          }}
        >
          <Dialog variant="Surface" data-testid="recovery-dialog">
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
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}

const recoverFailure = (error: unknown): string => {
  if (error instanceof BackendError && error.code === 'bad_request') {
    return 'That is not the recovery key or passphrase of this account.';
  }
  if (error instanceof BackendError && error.code === 'network') {
    return 'Could not reach the homeserver. Try again.';
  }
  return error instanceof Error ? error.message : 'Unexpected Error!';
};

type VerifyWithRecoveryProps = {
  onClose: () => void;
};
/** Asks for the recovery key and opens the account's recovery with it. */
export function VerifyWithRecovery({ onClose }: VerifyWithRecoveryProps) {
  const command = useCommand();
  const [state, recover] = useAsyncCallback<void, unknown, [string]>(
    useCallback(
      async (key) => {
        await command('crypto.recover', { key });
        onClose();
      },
      [command, onClose]
    )
  );
  const loading = state.status === AsyncStatus.Loading;

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (loading) return;
    const input = (evt.target as HTMLFormElement).keyInput as HTMLInputElement | undefined;
    const key = input?.value.trim();
    // The failure is shown from the state.
    if (key) recover(key).catch(() => undefined);
  };

  return (
    <RecoveryDialog title="Verify This Device" onClose={loading ? undefined : onClose}>
      <Box as="form" onSubmit={handleSubmit} direction="Column" gap="400">
        <Text size="T300">
          Enter the <b>Recovery Key</b> or passphrase of your account to verify this device and read
          your encrypted messages on it.
        </Text>
        <Box direction="Column" gap="100">
          <Text size="L400">Recovery Key or Passphrase</Text>
          <PasswordInput name="keyInput" size="400" autoFocus required readOnly={loading} />
          {state.status === AsyncStatus.Error && (
            <Text size="T200" style={{ color: color.Critical.Main }}>
              <b>{recoverFailure(state.error)}</b>
            </Text>
          )}
        </Box>
        <Button
          type="submit"
          variant="Primary"
          disabled={loading}
          before={loading && <Spinner size="200" variant="Primary" fill="Solid" />}
        >
          <Text size="B400">Verify</Text>
        </Button>
      </Box>
    </RecoveryDialog>
  );
}

function RecoveryKeyDisplay({ recoveryKey, onDone }: { recoveryKey: string; onDone: () => void }) {
  const [show, setShow] = useState(false);

  const handleDownload = () => {
    const blob = new Blob([recoveryKey], { type: 'text/plain;charset=us-ascii' });
    saveFile(blob, 'recovery-key.txt');
  };

  return (
    <Box direction="Column" gap="400">
      <Text size="T300">
        Store the Recovery Key in a safe place. You will need it to verify a new device and to read
        your encrypted messages there. It is not shown again.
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
          <Chip onClick={() => setShow(!show)} variant="Secondary" radii="Pill">
            <Text size="B300">{show ? 'Hide' : 'Show'}</Text>
          </Chip>
        </Box>
      </Box>
      <Box direction="Column" gap="200">
        <Button onClick={() => copyToClipboard(recoveryKey)}>
          <Text size="B400">Copy</Text>
        </Button>
        <Button onClick={handleDownload} fill="Soft">
          <Text size="B400">Download</Text>
        </Button>
        <Button onClick={onDone} variant="Secondary" fill="Soft">
          <Text size="B400">I Have Saved It</Text>
        </Button>
      </Box>
    </Box>
  );
}

type SetUpRecoveryProps = {
  onClose: () => void;
};
/** Turns recovery on for the account and shows the key it made, once. */
export function SetUpRecovery({ onClose }: SetUpRecoveryProps) {
  const command = useCommand();
  const [state, enable] = useAsyncCallback<string, unknown, [string | undefined]>(
    useCallback(
      async (passphrase) => (await command('crypto.enableRecovery', { passphrase })).recoveryKey,
      [command]
    )
  );
  const loading = state.status === AsyncStatus.Loading;

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (loading) return;
    const input = (evt.target as HTMLFormElement).passphraseInput as HTMLInputElement | undefined;
    enable(input?.value || undefined).catch(() => undefined);
  };

  if (state.status === AsyncStatus.Success) {
    // The key is gone once the dialog closes, so only the button closes it.
    return (
      <RecoveryDialog title="Set Up Recovery">
        <RecoveryKeyDisplay recoveryKey={state.data} onDone={onClose} />
      </RecoveryDialog>
    );
  }

  return (
    <RecoveryDialog title="Set Up Recovery" onClose={loading ? undefined : onClose}>
      <Box as="form" onSubmit={handleSubmit} direction="Column" gap="400">
        <Text size="T300">
          Generate a <b>Recovery Key</b> that keeps your encrypted messages readable when you log in
          on a new device or lose this one. Additionally, set a passphrase as a memorable
          alternative.
        </Text>
        <Box direction="Column" gap="100">
          <Text size="L400">Passphrase (Optional)</Text>
          <PasswordInput name="passphraseInput" size="400" readOnly={loading} />
        </Box>
        <Button
          type="submit"
          variant="Primary"
          disabled={loading}
          before={loading && <Spinner size="200" variant="Primary" fill="Solid" />}
        >
          <Text size="B400">Continue</Text>
        </Button>
        {state.status === AsyncStatus.Error && (
          <Text size="T200" style={{ color: color.Critical.Main }}>
            <b>{state.error instanceof Error ? state.error.message : 'Unexpected Error!'}</b>
          </Text>
        )}
      </Box>
    </RecoveryDialog>
  );
}

type UnverifiedNoticeProps = {
  onClose: () => void;
};
/** For a device that is not verified on an account without recovery. */
export function UnverifiedNotice({ onClose }: UnverifiedNoticeProps) {
  return (
    <RecoveryDialog title="Unverified Device" onClose={onClose}>
      <Text size="T300">
        This device is not verified, and your account has no recovery key to verify it with.
        Encrypted messages from before this login cannot be read here.
      </Text>
      <Text size="T300">
        Verifying with another device is not available in this version yet. Set up recovery on a
        device that is verified, then enter its key here.
      </Text>
      <Button onClick={onClose} variant="Secondary" fill="Soft">
        <Text size="B400">Close</Text>
      </Button>
    </RecoveryDialog>
  );
}
