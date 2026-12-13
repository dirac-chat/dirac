import React, { useCallback } from 'react';
import { QrLoginSupport } from '../../../backend/protocol.gen';
import { useAccount, useCommand, useStreamValue } from '../../../backend/hooks';
import { QrSignInDialog } from './QrSignInDialog';
import { shownQrLogin } from './qrSignIn';
import { useQrAttempt } from './useQrAttempt';

type LinkNewDeviceProps = {
  support: QrLoginSupport;
  canScan: boolean;
  onClose: () => void;
};

/** Signs in another device of the user's with this one, which is signed in. */
export function LinkNewDevice({ support, canScan, onClose }: LinkNewDeviceProps) {
  const account = useAccount();
  const command = useCommand();
  const stream = useStreamValue('devices.link', {}, account);
  const { attempt, error, start, stop } = useQrAttempt(
    useCallback(
      async (name, scanned) => {
        await command('devices.link', { attempt: name, scanned });
      },
      [command]
    ),
    useCallback(
      (name) => {
        command('devices.linkCancel', { attempt: name }).catch(() => undefined);
      },
      [command]
    )
  );
  return (
    <QrSignInDialog
      side="signedIn"
      canShow={support.show}
      canScan={canScan}
      state={shownQrLogin(stream, attempt)}
      error={error}
      onStart={start}
      onStop={stop}
      onCode={async (code) => {
        if (attempt !== undefined) await command('devices.linkCheckCode', { attempt, code });
      }}
      onClose={onClose}
    />
  );
}
