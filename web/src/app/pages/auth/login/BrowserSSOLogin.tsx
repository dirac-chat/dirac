import React, { useCallback, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import {
  Box,
  Button,
  Dialog,
  Header,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  Text,
  config,
} from 'folds';
import { useDesktopSettings } from '../../../hooks/useDesktopSettings';
import { isDesktopApp } from '../../../utils/desktop';
import { stopPropagation } from '../../../utils/keyboard';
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
  loginWithSsoInApp,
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

type ProxyChoiceProps = {
  onBrowser: () => void;
  onInApp: () => void;
  onCancel: () => void;
};
/**
 * Asks where to sign on when the app goes through a proxy: the system's
 * browser does not.
 */
function ProxyChoice({ onBrowser, onInApp, onCancel }: ProxyChoiceProps) {
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: onCancel,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Dialog variant="Surface" data-testid="sso-proxy-choice">
            <Header
              style={{ padding: `0 ${config.space.S200} 0 ${config.space.S400}` }}
              variant="Surface"
              size="500"
            >
              <Box grow="Yes">
                <Text size="H4">Single Sign-On and Your Proxy</Text>
              </Box>
            </Header>
            <Box style={{ padding: config.space.S400, paddingTop: 0 }} direction="Column" gap="400">
              <Text size="T300">
                Your web browser does not use the proxy you set in Dirac. If you sign in there, your
                homeserver and the sign-in provider see your own IP address.
              </Text>
              <Text size="T300">
                A sign-in window inside Dirac uses the proxy. It keeps no cookies, so you sign in to
                the provider again there even if your browser is signed in already.
              </Text>
              <Button variant="Primary" onClick={onInApp}>
                <Text size="B400">Sign In Inside Dirac</Text>
              </Button>
              <Button variant="Secondary" fill="Soft" onClick={onBrowser}>
                <Text size="B400">Use My Browser Anyway</Text>
              </Button>
              <Button variant="Secondary" fill="None" onClick={onCancel}>
                <Text size="B400">Cancel</Text>
              </Button>
            </Box>
          </Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}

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

  const settings = useDesktopSettings();
  const proxied = isDesktopApp() && !!settings?.activeProxyUrl;
  // The provider picked while the user chooses where to sign on.
  const [choosing, setChoosing] = useState<{ idpId?: string }>();

  const [loginState, startLogin] = useAsyncCallback<
    string,
    LoginFailure,
    [string | undefined, boolean]
  >(
    useCallback(
      (idpId, inApp) =>
        inApp
          ? loginWithSsoInApp(backend, account, server, idpId, displayName, action)
          : loginWithSso(backend, account, server, idpId, displayName, action),
      [backend, account, server, displayName, action]
    )
  );
  const [inApp, setInApp] = useState(false);
  const start = (idpId: string | undefined, inAppWindow: boolean) => {
    setChoosing(undefined);
    setInApp(inAppWindow);
    // The state carries the error; the rejection has no other consumer.
    startLogin(idpId, inAppWindow).catch(() => undefined);
  };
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
          if (proxied) setChoosing({ idpId });
          else start(idpId, false);
        }}
        iconUrl={iconUrl}
        saveScreenSpace={saveScreenSpace}
      />
      {loginState.status === AsyncStatus.Loading && (
        <Text size="T300" align="Center" data-testid="sso-in-browser">
          {inApp
            ? 'Continue in the sign-in window. Dirac carries on here once you have signed in there.'
            : 'Continue in your browser. Dirac carries on here once you have signed in there.'}
        </Text>
      )}
      {choosing && (
        <ProxyChoice
          onInApp={() => start(choosing.idpId, true)}
          onBrowser={() => start(choosing.idpId, false)}
          onCancel={() => setChoosing(undefined)}
        />
      )}
      {failure && <LoginTokenError message={failure} />}
    </Box>
  );
}
