import React, { useMemo } from 'react';
import { Box, Text, color } from 'folds';
import { Link, useSearchParams } from 'react-router-dom';
import { useAuthServer } from '../../../hooks/useAuthServer';
import { useServerInfo } from '../../../hooks/useServerInfo';
import { useAppBackend } from '../../../components/BackendLoader';
import { PasswordLoginForm } from './PasswordLoginForm';
import { SSOLogin } from '../SSOLogin';
import { TokenLogin } from './TokenLogin';
import { BrowserSSOLogin } from './BrowserSSOLogin';
import { OrDivider } from '../OrDivider';
import { getLoginPath, getRegisterPath, withSearchParam } from '../../pathUtils';
import { usePathWithOrigin } from '../../../hooks/usePathWithOrigin';
import { LoginPathSearchParams } from '../../paths';
import { useClientConfig } from '../../../hooks/useClientConfig';
import { rememberSsoAttempt, usablePendingAccount } from './loginUtil';

const getLoginTokenSearchParams = () => {
  // when using hasRouter query params in existing route
  // gets ignored by react-router, so we need to read it ourself
  // we only need to read loginToken as it's the only param that
  // is provided by external entity. example: SSO login
  const params = new URLSearchParams(window.location.search);
  const loginToken = params.get('loginToken');
  const ssoAttempt = params.get('ssoAttempt');
  return { loginToken, ssoAttempt };
};

const useLoginSearchParams = (searchParams: URLSearchParams): LoginPathSearchParams =>
  useMemo(
    () => ({
      username: searchParams.get('username') ?? undefined,
      email: searchParams.get('email') ?? undefined,
      loginToken: searchParams.get('loginToken') ?? undefined,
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
  const { hashRouter } = useClientConfig();
  const backend = useAppBackend();
  const { info, account, server: lookedUpServer } = useServerInfo();
  const [searchParams] = useSearchParams();
  const loginSearchParams = useLoginSearchParams(searchParams);
  const ssoRedirectUrl = usePathWithOrigin(getLoginPath(server));
  const outer = getLoginTokenSearchParams();
  const ssoAttempt = searchParams.get('ssoAttempt') ?? outer.ssoAttempt ?? undefined;
  const absoluteLoginPath = usePathWithOrigin(getLoginPath(server));

  if (hashRouter?.enabled && outer.loginToken) {
    window.location.replace(
      withSearchParam(absoluteLoginPath, {
        loginToken: outer.loginToken,
        ...(ssoAttempt ? { ssoAttempt } : {}),
      })
    );
  }

  if (!info.slidingSync) {
    return (
      <Box direction="Column" gap="500">
        <Text size="H2" priority="400">
          Login
        </Text>
        <Text style={{ color: color.Critical.Main }}>
          {`The homeserver "${server}" does not offer simplified sliding sync, which this app requires.`}
        </Text>
        <span data-spacing-node />
      </Box>
    );
  }

  return (
    <Box direction="Column" gap="500">
      <Text size="H2" priority="400">
        Login
      </Text>
      {loginSearchParams.loginToken && (
        <TokenLogin token={loginSearchParams.loginToken} ssoAttempt={ssoAttempt} />
      )}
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
      {info.sso && !backend.capabilities.includes('ssoLoopback') && (
        <>
          <SSOLogin
            providers={info.sso.providers.length > 0 ? info.sso.providers : undefined}
            ssoUrl={async (departure, idpId) => {
              // The login the token comes back for: never another, if this
              // one is used or removed before the browser returns.
              const attempt = await usablePendingAccount(backend, account, lookedUpServer);
              rememberSsoAttempt(attempt);
              return (
                await backend.client.request(
                  'auth.ssoUrl',
                  {
                    server: lookedUpServer,
                    redirectUrl: withSearchParam(ssoRedirectUrl, { ssoAttempt: departure }),
                    idpId,
                  },
                  attempt
                )
              ).url;
            }}
            iconUrl={(mxc) => providerIconUrl(info.baseUrl, mxc)}
            saveScreenSpace={info.passwordLogin}
          />
          <span data-spacing-node />
        </>
      )}
      {!info.passwordLogin && !info.sso && (
        <>
          <Text style={{ color: color.Critical.Main }}>
            {`This client does not support login on "${server}" homeserver. Password and SSO based login method not found.`}
          </Text>
          <span data-spacing-node />
        </>
      )}
      <Text align="Center">
        Do not have an account? <Link to={getRegisterPath(server)}>Register</Link>
      </Text>
    </Box>
  );
}
