import React, { useCallback, useState } from 'react';
import { Button, Overlay, OverlayBackdrop, Spinner, Text } from 'folds';
import { LoggedIn, QrLoginSupport } from '../../../../backend/protocol.gen';
import { useStreamValue } from '../../../../backend/hooks';
import { useAppBackend } from '../../../components/BackendLoader';
import { OverlayCenter } from '../../../components/OverlayCenter';
import { QrSignInDialog } from '../../../features/qr-sign-in/QrSignInDialog';
import { shownQrLogin } from '../../../features/qr-sign-in/qrSignIn';
import { useQrAttempt } from '../../../features/qr-sign-in/useQrAttempt';
import { useDeviceDisplayName } from '../../../hooks/useDeviceDisplayName';
import { navigateAfterModalHistory } from '../../../hooks/useModalHistoryClose';
import { useServerInfo } from '../../../hooks/useServerInfo';
import { useHandOver } from '../leftLogin';
import { LoginTokenError } from './TokenLogin';
import { LoginFailure, loginWithQr, useLoginComplete } from './loginUtil';

type QrLoginDialogProps = {
  support: QrLoginSupport;
  canScan: boolean;
  onDone: (result: LoggedIn) => void;
  onClose: () => void;
};

function QrLoginDialog({ support, canScan, onDone, onClose }: QrLoginDialogProps) {
  const backend = useAppBackend();
  const { account, server } = useServerInfo();
  const deviceName = useDeviceDisplayName();
  // The pending account it runs on: the page's, unless another tab used that.
  const [slot, setSlot] = useState(account);
  const stream = useStreamValue('auth.qr', {}, slot);
  const { attempt, error, start, stop } = useQrAttempt(
    useCallback(
      async (name, scanned) => {
        try {
          onDone(
            await loginWithQr(
              backend,
              account,
              { server, attempt: name, scanned, deviceName },
              setSlot
            )
          );
        } catch (failure) {
          throw new Error(
            (failure instanceof LoginFailure && failure.detail) || 'Failed to sign in.'
          );
        }
      },
      [backend, account, server, deviceName, onDone]
    ),
    useCallback(
      (name) => {
        backend.client.request('auth.qrCancel', { attempt: name }, slot).catch(() => undefined);
      },
      [backend, slot]
    )
  );
  return (
    <QrSignInDialog
      side="new"
      canShow={support.show}
      canScan={canScan}
      state={shownQrLogin(stream, attempt)}
      error={error}
      onStart={start}
      onStop={stop}
      onCode={async (code) => {
        if (attempt !== undefined) {
          await backend.client.request('auth.qrCheckCode', { attempt, code }, slot);
        }
      }}
      onClose={onClose}
    />
  );
}

/**
 * Signing in with a QR code and a device that is signed in: no password, and
 * this device ends up verified with the account's keys.
 */
export function QrLogin({ support, canScan }: { support: QrLoginSupport; canScan: boolean }) {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<LoggedIn>();
  const switchFailure = useLoginComplete(done);
  const handOver = useHandOver();
  const finish = useCallback(
    (result: LoggedIn) => {
      if (handOver(result)) return;
      // The phone's page gives its place in the history back before the app
      // takes the sign-in pages'.
      navigateAfterModalHistory(() => {
        setOpen(false);
        setDone(result);
      });
    },
    [handOver]
  );
  return (
    <>
      <Button
        variant="Secondary"
        fill="Soft"
        size="500"
        outlined
        onClick={() => {
          setDone(undefined);
          setOpen(true);
        }}
        data-testid="qr-login"
      >
        <Text as="span" size="B500">
          Sign In with QR Code
        </Text>
      </Button>
      {switchFailure && <LoginTokenError message={switchFailure} />}
      {open && (
        <QrLoginDialog
          support={support}
          canScan={canScan}
          onDone={finish}
          onClose={() => setOpen(false)}
        />
      )}
      <Overlay open={!!done && !switchFailure} backdrop={<OverlayBackdrop />}>
        <OverlayCenter>
          <Spinner variant="Secondary" size="600" />
        </OverlayCenter>
      </Overlay>
    </>
  );
}
