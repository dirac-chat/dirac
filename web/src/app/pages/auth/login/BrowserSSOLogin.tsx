import React, { useCallback } from 'react';
import { Box, Text } from 'folds';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useDeviceDisplayName } from '../../../hooks/useDeviceDisplayName';
import { useServerInfo } from '../../../hooks/useServerInfo';
import { useAppBackend } from '../../../components/BackendLoader';
import { SSOLogin, SSOProvider } from '../SSOLogin';
import { LoginTokenError } from './TokenLogin';
import type { SsoAction } from '../../../../backend/protocol.gen';
import {
  ALREADY_SIGNED_IN_MESSAGE,
  LoginError,
  LoginFailure,
  loginWithSso,
  rateLimitedMessage,
  useLoginComplete,
} from './loginUtil';

const FAILURES: Record<LoginError, string | undefined> = {
  [LoginError.Forbidden]: 'The homeserver did not accept the sign-in.',
  [LoginError.UserDeactivated]: 'This account has been deactivated.',
  [LoginError.InvalidRequest]: 'Failed to login. Part of your request data is invalid.',
  // Said with the time to wait, below.
  [LoginError.RateLimited]: undefined,
  [LoginError.AlreadySignedIn]: ALREADY_SIGNED_IN_MESSAGE,
  [LoginError.UnsupportedServer]: 'Single sign-on in the browser is not available here.',
  [LoginError.Cancelled]: 'The sign-in in the browser did not finish. Try again.',
  [LoginError.ServerNotAllowed]: undefined,
  [LoginError.InvalidServer]: undefined,
  [LoginError.Unknown]: 'Failed to login. Unknown reason.',
};

type BrowserSSOLoginProps = {
  providers?: SSOProvider[];
  /** What the user came for; logging in when absent. */
  action?: SsoAction;
  iconUrl?: (mxc: string) => string | undefined;
  saveScreenSpace?: boolean;
};

/**
 * Single sign-on in the system's browser, for the desktop and mobile apps:
 * the backend opens the browser, the homeserver sends it back to the
 * backend, and the app logs in. The page stays where it is meanwhile.
 */
export function BrowserSSOLogin({
  providers,
  action,
  iconUrl,
  saveScreenSpace,
}: BrowserSSOLoginProps) {
  const displayName = useDeviceDisplayName();
  const backend = useAppBackend();
  const { account, server } = useServerInfo();

  const [loginState, startLogin] = useAsyncCallback<string, LoginFailure, [string | undefined]>(
    useCallback(
      (idpId) => loginWithSso(backend, account, server, idpId, displayName, action),
      [backend, account, server, displayName, action]
    )
  );
  useLoginComplete(loginState.status === AsyncStatus.Success ? loginState.data : undefined);

  let failure: string | undefined;
  if (loginState.status === AsyncStatus.Error) {
    failure =
      loginState.error.errcode === LoginError.RateLimited
        ? rateLimitedMessage(loginState.error)
        : FAILURES[loginState.error.errcode];
  }

  return (
    <Box direction="Column" gap="400">
      <SSOLogin
        providers={providers}
        onStart={(idpId) => {
          // The state carries the error; the rejection has no other consumer.
          startLogin(idpId).catch(() => undefined);
        }}
        iconUrl={iconUrl}
        saveScreenSpace={saveScreenSpace}
      />
      {loginState.status === AsyncStatus.Loading && (
        <Text size="T300" align="Center" data-testid="sso-in-browser">
          Continue in your browser. Dirac carries on here once you have signed in there.
        </Text>
      )}
      {failure && <LoginTokenError message={failure} />}
    </Box>
  );
}
