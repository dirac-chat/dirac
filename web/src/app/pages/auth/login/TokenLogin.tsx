import React, { useCallback, useEffect, useRef } from 'react';
import { Box, Icon, Icons, Text } from 'folds';
import type { LoggedIn } from '../../../../backend/protocol.gen';
import { useAppBackend } from '../../../components/BackendLoader';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useDeviceDisplayName } from '../../../hooks/useDeviceDisplayName';
import { useServerInfo } from '../../../hooks/useServerInfo';
import { AuthWaiting } from '../AuthWaiting';
import { useHandOver } from '../leftLogin';
import { useSignInUnderWay } from '../signInUnderWay';
import * as css from '../styles.css';
import { LoginFailure, loginWithToken, takeSsoAttempt, useLoginComplete } from './loginUtil';
import { tokenReason } from './signInReason';

/** Why a sign-in that needed no form failed: the page below it can still be used. */
export function LoginTokenError({ message }: { message: string }) {
  return (
    <div className={css.TokenFailure} role="alert">
      <Icon size="300" filled src={Icons.Warning} />
      <Box direction="Column" gap="100">
        <Text size="L400">Token sign-in</Text>
        <Text size="T300">
          <b>{message}</b>
        </Text>
      </Box>
    </div>
  );
}

type TokenLoginProps = {
  token: string;
  /** The sign-on that brought it back. */
  ssoAttempt?: string;
  /** The pending account the sign-on was for; else the one that this tab remembers. */
  slot?: string;
};

/** Signs in with the token of a single sign-on, at once and once. */
export function TokenLogin({ token, ssoAttempt, slot }: TokenLoginProps) {
  const backend = useAppBackend();
  const { server, account } = useServerInfo();
  const deviceName = useDeviceDisplayName();
  const handOver = useHandOver();
  const [login, signIn] = useAsyncCallback<LoggedIn, LoginFailure, [string | undefined]>(
    useCallback(
      async (target) => {
        const result = await loginWithToken(backend, account, server, token, deviceName, target);
        handOver(result);
        return result;
      },
      [backend, account, server, token, deviceName, handOver]
    )
  );
  const sent = useRef(false);
  useEffect(() => {
    if (sent.current) return;
    sent.current = true;
    // Remembered for one token only: taking it away is part of sending.
    signIn(slot ?? takeSsoAttempt());
  }, [signIn, slot]);

  const notOpened = useLoginComplete(
    login.status === AsyncStatus.Success ? login.data : undefined,
    ssoAttempt
  );
  const failure = login.status === AsyncStatus.Error ? tokenReason(login.error) : notOpened;
  const pending = login.status !== AsyncStatus.Error && !notOpened;
  useSignInUnderWay(pending);

  if (failure) return <LoginTokenError message={failure} />;
  return pending ? <AuthWaiting label="Signing in" /> : null;
}
