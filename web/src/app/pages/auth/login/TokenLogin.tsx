import { Box, Icon, Icons, Text, color, config } from 'folds';
import React, { useCallback, useEffect, useState } from 'react';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useDeviceDisplayName } from '../../../hooks/useDeviceDisplayName';
import { useServerInfo } from '../../../hooks/useServerInfo';
import { useAppBackend } from '../../../components/BackendLoader';
import {
  alreadySignedInMessage,
  certificateRefused,
  EXPIRED_SSO,
  LoginError,
  LoginFailure,
  loginWithToken,
  notSecure,
  rateLimitedMessage,
  unknownFailureMessage,
  useLoginComplete,
  redirected,
  takeSsoAttempt,
} from './loginUtil';
import { AuthWaiting } from '../AuthWaiting';
import { useHandOver } from '../leftLogin';
import { useSignInUnderWay } from '../signInUnderWay';
import type { LoggedIn } from '../../../../backend/protocol.gen';

export function LoginTokenError({ message }: { message: string }) {
  return (
    <Box
      role="alert"
      style={{
        backgroundColor: color.Critical.Container,
        color: color.Critical.OnContainer,
        padding: config.space.S300,
        borderRadius: config.radii.R400,
      }}
      justifyContent="Start"
      alignItems="Start"
      gap="300"
    >
      <Icon size="300" filled src={Icons.Warning} />
      <Box direction="Column" gap="100">
        <Text size="L400">Token sign-in</Text>
        <Text size="T300">
          <b>{message}</b>
        </Text>
      </Box>
    </Box>
  );
}

type TokenLoginProps = {
  token: string;
  ssoAttempt?: string;
  /** The pending account the sign-on was started on, when its starter knows it. */
  slot?: string;
};
export function TokenLogin({ token, ssoAttempt, slot }: TokenLoginProps) {
  const displayName = useDeviceDisplayName();
  const backend = useAppBackend();
  const { account, server } = useServerInfo();
  // The login the sign-on was started for, in this tab: the token logs in
  // there or nowhere.
  const [attempt] = useState(() => slot ?? takeSsoAttempt());

  const handOver = useHandOver();
  const [loginState, startLogin] = useAsyncCallback<LoggedIn, LoginFailure, []>(
    useCallback(async () => {
      const result = await loginWithToken(backend, account, server, token, displayName, attempt);
      handOver(result);
      return result;
    }, [backend, account, server, token, displayName, attempt, handOver])
  );

  useEffect(() => {
    // The state carries the error; the rejection has no other consumer.
    startLogin().catch(() => undefined);
  }, [startLogin]);

  const switchFailure = useLoginComplete(
    loginState.status === AsyncStatus.Success ? loginState.data : undefined,
    ssoAttempt
  );
  const pending = loginState.status !== AsyncStatus.Error && !switchFailure;
  useSignInUnderWay(pending);

  return (
    <>
      {switchFailure && <LoginTokenError message={switchFailure} />}
      {loginState.status === AsyncStatus.Error && (
        <>
          {loginState.error.errcode === LoginError.Forbidden && (
            <LoginTokenError message="Invalid login token." />
          )}
          {loginState.error.errcode === LoginError.UserDeactivated && (
            <LoginTokenError message="This account has been deactivated." />
          )}
          {loginState.error.errcode === LoginError.InvalidRequest && (
            <LoginTokenError message="Couldn’t sign in. The server rejected part of the request." />
          )}
          {loginState.error.errcode === LoginError.RateLimited && (
            <LoginTokenError message={rateLimitedMessage(loginState.error)} />
          )}
          {loginState.error.errcode === LoginError.AlreadySignedIn && (
            <LoginTokenError message={alreadySignedInMessage(loginState.error.detail)} />
          )}
          {loginState.error.errcode === LoginError.UnsupportedServer && (
            <LoginTokenError message="This homeserver doesn’t support simplified sliding sync, which Dirac needs to sign you in." />
          )}
          {loginState.error.errcode === LoginError.UntrustedCertificate && (
            <LoginTokenError message={certificateRefused} />
          )}
          {loginState.error.errcode === LoginError.NotSecure && (
            <LoginTokenError message={notSecure} />
          )}
          {loginState.error.errcode === LoginError.Redirected && (
            <LoginTokenError message={redirected} />
          )}
          {loginState.error.errcode === LoginError.Expired && (
            <LoginTokenError message={EXPIRED_SSO} />
          )}
          {loginState.error.errcode === LoginError.Unknown && (
            <LoginTokenError message={unknownFailureMessage(loginState.error.detail)} />
          )}
        </>
      )}
      {pending && <AuthWaiting label="Signing in" />}
    </>
  );
}
