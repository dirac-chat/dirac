import React, { useEffect, useMemo, useState } from 'react';
import { Box, Text, color } from 'folds';
import { Link, useSearchParams } from 'react-router-dom';
import { useAuthServer } from '../../../hooks/useAuthServer';
import { useServerInfo } from '../../../hooks/useServerInfo';
import { useAppBackend } from '../../../components/BackendLoader';
import { PasswordLoginForm } from './PasswordLoginForm';
import { SSOLogin } from '../SSOLogin';
import { LoginTokenError, TokenLogin } from './TokenLogin';
import { BrowserSSOLogin } from './BrowserSSOLogin';
import { OrDivider } from '../OrDivider';
import { QrLogin } from './QrLogin';
import { useCanScan } from '../../../features/verification/qr';
import { LoginPathSearchParams } from '../../paths';
import { useClientConfig } from '../../../hooks/useClientConfig';
import { usablePendingAccount } from './loginUtil';
import { useAuthFlow } from '../authFlow';
import { consumeSsoReturn, peekSsoRefusal, peekSsoReturn } from '../ssoReturn';
import { desktopTabHost } from '../../../../backend/serverHost';
import { TermsNotice } from '../TermsNotice';

/** What the login page says of a token it was sent back with but did not ask for. */
const NOT_HERE =
  'This sign-in was not started in this tab, or it ended. Start it again to sign in here.';

const useLoginSearchParams = (searchParams: URLSearchParams): LoginPathSearchParams =>
  useMemo(
    () => ({
      username: searchParams.get('username') ?? undefined,
      email: searchParams.get('email') ?? undefined,
    }),
    [searchParams]
  );

/**
 * Where a provider icon loads from before anyone is logged in: the media
 * endpoint that needs no authentication. Servers that have turned it off
 * show no icon.
 */
export const providerIconUrl = (baseUrl: string, mxc: string): string | undefined => {
  const [, serverName, mediaId] = mxc.match(/^mxc:\/\/([^/]+)\/([^/?#]+)$/) ?? [];
  if (!serverName || !mediaId) return undefined;
  const url = new URL(
    `/_matrix/media/v3/thumbnail/${encodeURIComponent(serverName)}/${encodeURIComponent(mediaId)}`,
    baseUrl
  );
  url.search = new URLSearchParams({ width: '96', height: '96', method: 'crop' }).toString();
  return url.toString();
};

export function Login() {
  const server = useAuthServer();
  const { hashRouter, allowCustomHomeservers } = useClientConfig();
  const backend = useAppBackend();
  const { info, account, server: lookedUpServer } = useServerInfo();
  const [searchParams] = useSearchParams();
  const loginSearchParams = useLoginSearchParams(searchParams);
  const flow = useAuthFlow();
  // A token single sign-on came back with, taken out of the address as the
  // app started (`ssoReturn.ts`). Add Account takes its own another way.
  const [returned] = useState(() => (flow.inDialog ? undefined : peekSsoReturn()));
  const [refused] = useState(() => !flow.inDialog && peekSsoRefusal());
  useEffect(() => {
    if (returned || refused) consumeSsoReturn();
  }, [returned, refused]);

  const canScan = useCanScan();
  // A code that is scanned names its own homeserver.
  const scans = canScan && allowCustomHomeservers !== false;
  const qrLogin = info.qrLogin && (info.qrLogin.show || scans) ? info.qrLogin : undefined;

  if (!info.slidingSync) {
    return (
      <Box direction="Column" gap="500">
        {!flow.inDialog && (
          <Text size="H2" priority="400">
            Login
          </Text>
        )}
        <Text style={{ color: color.Critical.Main }}>
          {`The homeserver "${server}" does not offer simplified sliding sync, which this app requires.`}
        </Text>
        <span data-spacing-node />
      </Box>
    );
  }

  return (
    <Box direction="Column" gap="500">
      {!flow.inDialog && (
        <Text size="H2" priority="400">
          Login
        </Text>
      )}
      {returned && <TokenLogin token={returned.token} ssoAttempt={returned.attempt} />}
      {refused && <LoginTokenError message={NOT_HERE} />}
      {info.passwordLogin && (
        <>
          <PasswordLoginForm
            defaultUsername={loginSearchParams.username}
            defaultEmail={loginSearchParams.email}
          />
          <span data-spacing-node />
          {info.sso && <OrDivider />}
        </>
      )}
      {info.sso && backend.capabilities.includes('ssoLoopback') && (
        <>
          <BrowserSSOLogin
            providers={info.sso.providers.length > 0 ? info.sso.providers : undefined}
            iconUrl={(mxc) => providerIconUrl(info.baseUrl, mxc)}
            saveScreenSpace={info.passwordLogin}
          />
          <span data-spacing-node />
        </>
      )}
      {/* Single sign-on that comes back to this page: never in a tab of the
          desktop app, whose address is its secret name (the app's backend
          signs on through the system's browser instead). */}
      {info.sso && !backend.capabilities.includes('ssoLoopback') && !desktopTabHost() && (
        <>
          <SSOLogin
            providers={info.sso.providers.length > 0 ? info.sso.providers : undefined}
            popup={flow.sso.popup}
            ssoUrl={async (departure, idpId) => {
              // The login the token comes back for: never another, if this
              // one is used or removed before the browser returns.
              const attempt = await usablePendingAccount(backend, account, lookedUpServer);
              const { url } = await backend.client.request(
                'auth.ssoUrl',
                {
                  server: lookedUpServer,
                  redirectUrl: flow.sso.returnUrl(lookedUpServer, departure, hashRouter),
                  idpId,
                },
                attempt
              );
              return flow.sso.depart(departure, attempt, lookedUpServer) ? url : undefined;
            }}
            iconUrl={(mxc) => providerIconUrl(info.baseUrl, mxc)}
            saveScreenSpace={info.passwordLogin}
          />
          <span data-spacing-node />
        </>
      )}
      {qrLogin && (
        <>
          {(info.passwordLogin || info.sso) && <OrDivider />}
          <QrLogin support={qrLogin} canScan={scans} />
          <span data-spacing-node />
        </>
      )}
      {!info.passwordLogin && !info.sso && !qrLogin && (
        <>
          <Text style={{ color: color.Critical.Main }}>
            {`This client does not support login on "${server}" homeserver. Password and SSO based login method not found.`}
          </Text>
          <span data-spacing-node />
        </>
      )}
      <Text align="Center">
        Do not have an account? <Link to={flow.registerPath(server)}>Register</Link>
      </Text>
      <TermsNotice />
    </Box>
  );
}
