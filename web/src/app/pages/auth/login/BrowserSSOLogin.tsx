import React, { useCallback, useState } from 'react';
import { Box, Button, Spinner, Text } from 'folds';
import { useLaunchProxy } from '../../../hooks/useLaunchProxy';
import { ProxyChoice } from '../../../components/ProxyChoice';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useDeviceDisplayName } from '../../../hooks/useDeviceDisplayName';
import { useServerInfo } from '../../../hooks/useServerInfo';
import { useAppBackend } from '../../../components/BackendLoader';
import { useHandOver } from '../leftLogin';
import { useSignInUnderWay } from '../signInUnderWay';
import { SSOLogin, SSOProvider } from '../SSOLogin';
import { LoginTokenError } from './TokenLogin';
import type { LoggedIn, SsoAction } from '../../../../backend/protocol.gen';
import {
  alreadySignedInMessage,
  certificateRefused,
  notSecure,
  redirected,
  LoginError,
  LoginFailure,
  loginWithSso,
  loginWithSsoInApp,
  EXPIRED_SSO,
  rateLimitedMessage,
  unknownFailureMessage,
  useLoginComplete,
} from './loginUtil';

const FAILURES: Record<LoginError, string | undefined> = {
  [LoginError.Forbidden]: 'The homeserver did not accept the sign-in.',
  [LoginError.UserDeactivated]: 'This account has been deactivated.',
  [LoginError.InvalidRequest]: 'Couldn’t sign in. The server rejected part of the request.',
  // Said with the time to wait, below.
  [LoginError.RateLimited]: undefined,
  // Said with the reason, below.
  [LoginError.AlreadySignedIn]: undefined,
  [LoginError.UnsupportedServer]: 'Single sign-on in the browser is not available here.',
  [LoginError.Cancelled]: 'The sign-in in the browser did not finish. Try again.',
  [LoginError.Replaced]: undefined,
  // Said with the reason, below.
  [LoginError.InAppUnavailable]: undefined,
  [LoginError.ServerNotAllowed]: undefined,
  [LoginError.InvalidServer]: undefined,
  [LoginError.UntrustedCertificate]: certificateRefused,
  [LoginError.NotSecure]: notSecure,
  [LoginError.Redirected]: redirected,
  [LoginError.Expired]: EXPIRED_SSO,
  // Said with the reason, below.
  [LoginError.Unknown]: undefined,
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
 * backend, and the app logs in. The page stays where it is meanwhile. With
 * a proxy set, which the browser does not use, the user may sign on in a
 * window of the app instead.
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

  const proxy = useLaunchProxy();
  const proxied = proxy.state === 'known' && proxy.proxied;
  // The provider picked while the user chooses where to sign on.
  const [choosing, setChoosing] = useState<{ idpId?: string }>();

  const handOver = useHandOver();
  const [loginState, startLogin] = useAsyncCallback<
    LoggedIn,
    LoginFailure,
    [string | undefined, boolean]
  >(
    useCallback(
      async (idpId, inApp) => {
        const signOn = inApp ? loginWithSsoInApp : loginWithSso;
        const result = await signOn(backend, account, server, idpId, displayName, action);
        handOver(result);
        return result;
      },
      [backend, account, server, displayName, action, handOver]
    )
  );
  const [inApp, setInApp] = useState(false);
  const start = (idpId: string | undefined, inAppWindow: boolean) => {
    setChoosing(undefined);
    setInApp(inAppWindow);
    // The state carries the error; the rejection has no other consumer.
    startLogin(idpId, inAppWindow).catch(() => undefined);
  };
  const switchFailure = useLoginComplete(
    loginState.status === AsyncStatus.Success ? loginState.data : undefined
  );
  // While only the browser is waited for, another way may be taken.
  useSignInUnderWay(loginState.status === AsyncStatus.Success && !switchFailure);

  let failure: string | undefined = switchFailure;
  if (loginState.status === AsyncStatus.Error) {
    const { error } = loginState;
    if (error.errcode === LoginError.RateLimited) failure = rateLimitedMessage(error);
    else if (error.errcode === LoginError.AlreadySignedIn) {
      failure = alreadySignedInMessage(error.detail);
    } else if (error.errcode === LoginError.InAppUnavailable) {
      failure = `The sign-in window cannot open: ${error.detail ?? 'unknown reason'}.`;
    } else if (error.errcode === LoginError.Expired) {
      failure = error.detail ?? EXPIRED_SSO;
    } else if (error.errcode === LoginError.Unknown) {
      failure = unknownFailureMessage(error.detail);
    } else failure = FAILURES[error.errcode];
  }

  // Until the app knows whether it uses a proxy, it cannot tell the user
  // that the browser would not.
  if (proxy.state === 'loading') {
    return (
      <Box justifyContent="Center" gap="200" alignItems="Center" data-testid="sso-proxy-loading">
        <Spinner size="200" variant="Secondary" />
        <Text size="T300">Checking your proxy settings…</Text>
      </Box>
    );
  }
  if (proxy.state === 'failed') {
    return (
      <Box direction="Column" gap="200" data-testid="sso-proxy-failed">
        <LoginTokenError message="Dirac could not read its proxy settings, so it does not offer single sign-on: your browser might not use the proxy you set." />
        <Button variant="Secondary" fill="Soft" onClick={proxy.retry}>
          <Text size="B400">Try Again</Text>
        </Button>
      </Box>
    );
  }

  return (
    <Box direction="Column" gap="400">
      <SSOLogin
        providers={providers}
        onStart={(idpId) => {
          if (proxied) setChoosing({ idpId });
          else start(idpId, false);
        }}
        iconUrl={iconUrl}
        saveScreenSpace={saveScreenSpace}
      />
      {loginState.status === AsyncStatus.Loading && (
        <Text size="T300" align="Center" data-testid="sso-in-browser">
          {inApp
            ? 'Finish signing in in the sign-in window. Dirac will continue automatically.'
            : 'Finish signing in in your browser. Dirac will continue automatically.'}
        </Text>
      )}
      {choosing && (
        <ProxyChoice
          title="Single Sign-On and Your Proxy"
          inAppLabel="Sign In Inside Dirac"
          onInApp={() => start(choosing.idpId, true)}
          onBrowser={() => start(choosing.idpId, false)}
          onCancel={() => setChoosing(undefined)}
        >
          <Text size="T300">
            Your web browser does not use the proxy you set in Dirac. If you sign in there, your
            homeserver and the sign-in provider see your own IP address.
          </Text>
          <Text size="T300">
            The sign-in window in Dirac uses your proxy. It doesn’t keep cookies, so you’ll need to
            sign in again even if you’re signed in through your browser.
          </Text>
        </ProxyChoice>
      )}
      {failure && <LoginTokenError message={failure} />}
    </Box>
  );
}
