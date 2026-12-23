import { Box, Icon, Icons, Overlay, OverlayBackdrop, Spinner, Text, color, config } from 'folds';
import React, { useCallback, useEffect, useState } from 'react';
import { OverlayCenter } from '../../../components/OverlayCenter';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useDeviceDisplayName } from '../../../hooks/useDeviceDisplayName';
import { useServerInfo } from '../../../hooks/useServerInfo';
import { useAppBackend } from '../../../components/BackendLoader';
import {
  alreadySignedInMessage,
  EXPIRED_SSO,
  LoginError,
  LoginFailure,
  loginWithToken,
  rateLimitedMessage,
  unknownFailureMessage,
  useLoginComplete,
  redirected,
  takeSsoAttempt,
} from './loginUtil';
import { useHandOver } from '../leftLogin';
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
        <Text size="L400">Token Login</Text>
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
            <LoginTokenError message="Failed to login. Part of your request data is invalid." />
          )}
          {loginState.error.errcode === LoginError.RateLimited && (
            <LoginTokenError message={rateLimitedMessage(loginState.error)} />
          )}
          {loginState.error.errcode === LoginError.AlreadySignedIn && (
            <LoginTokenError message={alreadySignedInMessage(loginState.error.detail)} />
          )}
          {loginState.error.errcode === LoginError.UnsupportedServer && (
            <LoginTokenError message="Failed to login. This homeserver does not offer simplified sliding sync, which this app requires." />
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
      <Overlay
        open={loginState.status !== AsyncStatus.Error && !switchFailure}
        backdrop={<OverlayBackdrop />}
      >
        <OverlayCenter>
          <Spinner size="600" variant="Secondary" />
        </OverlayCenter>
      </Overlay>
    </>
  );
}
